import { describe, expect, it } from "vitest";
import type { GameSnapshot } from "@pressmake/protocol";
import {
  ACTION_CONTROL_END_TICK,
  SANDBOX_CONTROL_END_TICK,
  actionRecordingEndTick,
  describeMetricsDiff,
  IN_PAGE_INSTALL_CONTACT_OBSERVER,
  evaluateSameTickDifferential,
  evaluateRestartCleanliness,
  isNonDeterministicAudioAmplitudeKey,
  parseDrainedTrajectory,
} from "./core-assertions.js";
import { formatHorizontalOverflowFailureMessage } from "./runner.js";

it("matches one landing per prior takeoff across actors, buses and restarts", () => {
  const host = {} as {
    __pmContactEvent: (bus: object, event: object | null) => void;
    __pmContactEvidence: () => { accepted: number; observed: number; unmatched: number };
  };
  new Function("window", IN_PAGE_INSTALL_CONTACT_OBSERVER)(host);
  const a = {}, b = {};
  const emit = (bus: object, kind: string, tick: number, objectId = "a") =>
    host.__pmContactEvent(bus, { kind, tick, objectId, speed: 3, intensity: 1 });
  emit(a, "air_takeoff", 4);
  emit(b, "land", 5);
  emit(a, "land", 5, "b");
  emit(a, "land", 6);
  for (let i = 7; i < 17; i++) emit(a, "land", i);
  expect(host.__pmContactEvidence()).toEqual({ observed: 13, accepted: 1, unmatched: 12 });
  emit(a, "air_takeoff", 17);
  host.__pmContactEvent(a, null);
  emit(a, "land", 18);
  emit(a, "ground_carve", 19);
  expect(host.__pmContactEvidence()).toEqual({ observed: 3, accepted: 1, unmatched: 2 });
});

function makeSnapshot(metrics: GameSnapshot["metrics"], tick = 8): GameSnapshot {
  return {
    schemaVersion: 1,
    phase: "playing",
    sceneId: "arena",
    tick,
    seed: 42,
    metrics,
    recentEvents: [],
    objects: [],
  };
}

it("isolates restart projection jitter from logic, camera, collision and identity regressions", () => {
  const snapshot = (y: number, h: number, metrics = { cameraYaw: 1, collision: false }, id = "subject") => ({
    ...makeSnapshot(metrics), objects: [{ objectId: id, sceneId: "arena", kind: "actor", label: "Subject",
      screenBounds: { x: 0.4, y, w: 0.12, h } }],
  });
  const point = (s: GameSnapshot) => ({ tick: s.tick, x: 0, y: 0, boostCharge: 0, score: 0, recentEvents: [], snapshot: s });
  const baseline = snapshot(0.5035, 0.107);
  const check = (after: GameSnapshot) => evaluateRestartCleanliness(
    baseline, makeSnapshot({}, 120), after, [point(baseline)], { points: [point(after)], violations: [] },
    42, "arena", "generic-interactive",
  ).ok;
  expect(check(snapshot(0.4984, 0.0999))).toBe(true);
  expect(check(snapshot(0.46, 0.107))).toBe(false);
  expect(check(snapshot(0.5035, 0.107, { cameraYaw: 1.1, collision: false }))).toBe(false);
  expect(check(snapshot(0.5035, 0.107, { cameraYaw: 1, collision: true }))).toBe(false);
  expect(check(snapshot(0.5035, 0.107, undefined, "other"))).toBe(false);
  expect(check({ ...baseline, objects: [] })).toBe(false);
  expect(check({ ...baseline, tick: 121 })).toBe(false);
});

describe("core-assertions determinism diffing & overflow diagnostics", () => {
  it("isolates exact numeric frame timings while preserving gameplay and malformed values", () => {
    for (const key of ["frameMs", "frameTimeMs", "cpuFrameMs", "gpuFrameMs", "renderMs", "hostFrameMs"]) {
      const base = makeSnapshot({ [key]: 16.7 });
      expect(describeMetricsDiff(base, makeSnapshot({ [key]: 29 }))).toEqual([]);
      for (const invalid of ["ready", false, -1, NaN]) {
        expect(describeMetricsDiff(base, makeSnapshot({ [key]: invalid }))).toHaveLength(1);
      }
    }
    for (const key of ["frameMsScore", "hitFrameMs", "actionTimeMs", "cooldownMs", "renderCount", "score"]) {
      expect(describeMetricsDiff(makeSnapshot({ [key]: 1 }), makeSnapshot({ [key]: 2 }))).toHaveLength(1);
    }
  });

  it("ignores real-time hardware audio amplitude jitter in describeMetricsDiff while strictly catching deterministic state divergence", () => {
    for (const key of ["audioOutputPeak", "audioPeakDelta", "audioRms", "audioWindLevel"]) {
      expect(isNonDeterministicAudioAmplitudeKey(key)).toBe(true);
    }
    for (const key of ["audioCueCount", "audioMuted", "audioUnlocked", "audioContextState", "playerHp", "score"]) {
      expect(isNonDeterministicAudioAmplitudeKey(key)).toBe(false);
    }

    const baseMetrics: GameSnapshot["metrics"] = {
      playerHp: 100,
      opponentHp: 100,
      playerX: 5,
      score: 0,
      audioMuted: false,
      audioUnlocked: true,
      audioContextState: "running",
      audioCueCount: 2,
      audioOutputPeak: 0,
      audioPeakDelta: 0,
      audioRms: 0,
      audioWindLevel: 0.05,
    };

    const ctrl = makeSnapshot(baseMetrics, 8);
    const bgmJitter = makeSnapshot(
      {
        ...baseMetrics,
        audioOutputPeak: 0.859315,
        audioPeakDelta: 0.70563,
        audioRms: 0.084955,
        audioWindLevel: 0.42,
      },
      8,
    );

    // Looping BGM AnalyserNode amplitude jitter must not break baseline or post-restart determinism diffing.
    expect(describeMetricsDiff(ctrl, bgmJitter, undefined, "ctrl", "postRestart")).toEqual([]);

    // Deterministic audio state and gameplay metrics MUST still trigger exact divergence reports.
    const diverged = makeSnapshot(
      {
        ...baseMetrics,
        audioOutputPeak: 0.5,
        audioCueCount: 5,
        audioMuted: true,
        audioUnlocked: false,
        audioContextState: "suspended",
        playerHp: 82,
        opponentHp: 74,
        playerX: 6,
        score: 150,
      },
      8,
    );
    const diffs = describeMetricsDiff(ctrl, diverged, undefined, "ctrl", "postRestart");
    expect(diffs).toEqual(
      expect.arrayContaining([
        expect.stringContaining("metric.audioCueCount"),
        expect.stringContaining("metric.audioMuted"),
        expect.stringContaining("metric.audioUnlocked"),
        expect.stringContaining("metric.audioContextState"),
        expect.stringContaining("metric.playerHp"),
        expect.stringContaining("metric.opponentHp"),
        expect.stringContaining("metric.playerX"),
        expect.stringContaining("metric.score"),
      ]),
    );
    expect(diffs.some((d) => d.includes("audioOutputPeak"))).toBe(false);
  });

  it("reports malformed non-numeric values even under audio amplitude metric keys", () => {
    const ctrl = makeSnapshot({ audioOutputPeak: 0.12 });
    const bad = makeSnapshot({ audioOutputPeak: "broken" });
    expect(describeMetricsDiff(ctrl, bad)).toEqual([
      'metric.audioOutputPeak (ctrl=0.12, input="broken")',
    ]);
  });

  it("requires a gameplay change after input and rejects a pre-input position mismatch alongside amplitude jitter", () => {
    const mode = "generic-interactive";
    const start = makeSnapshot({ playerX: 5, score: 0, audioOutputPeak: 0.12 });
    const beforeInput = makeSnapshot({ ...start.metrics, audioOutputPeak: 0.8 });
    const controlAfter = makeSnapshot(start.metrics, 9);
    const inputAfter = makeSnapshot(beforeInput.metrics, 9);
    const control = parseDrainedTrajectory([start, controlAfter], [], mode);
    const compare = (before: GameSnapshot, after: GameSnapshot) => evaluateSameTickDifferential(
      control,
      parseDrainedTrajectory([before, after], [], mode),
      start,
      before,
      { tick: before.tick, recentEvents: [] },
      mode,
    );

    expect(compare(beforeInput, inputAfter)).toMatchObject({ ok: false, reason: expect.stringContaining("zero observable") });
    expect(compare(beforeInput, makeSnapshot({ ...inputAfter.metrics, playerX: 6 }, 9)).ok).toBe(true);
    expect(compare(makeSnapshot({ ...beforeInput.metrics, playerX: 6 }), inputAfter)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("metric.playerX"),
    });
  });

  it("formats boot-failure horizontal overflow message clearly instead of reporting equal scrollWidth/clientWidth", () => {
    expect(
      formatHorizontalOverflowFailureMessage("page.goto timeout after 5000ms", 1280, 1280),
    ).toBe("Cannot verify horizontal overflow because boot failed: page.goto timeout after 5000ms");
    expect(formatHorizontalOverflowFailureMessage(null, 1340, 1280)).toBe(
      "Horizontal overflow detected: scrollWidth=1340 > clientWidth=1280",
    );
    expect(formatHorizontalOverflowFailureMessage(undefined, 420, 390)).toBe(
      "Horizontal overflow detected: scrollWidth=420 > clientWidth=390",
    );
  });

  it("Y17: relaxes action and sandbox control end ticks to 180 and 120 for countdown and slow-start games", () => {
    expect(ACTION_CONTROL_END_TICK).toBe(180);
    expect(SANDBOX_CONTROL_END_TICK).toBe(120);
    // A racing game with a ~2.2s launch countdown (input delivered around tick 140) stays inside the 180-tick window.
    expect(actionRecordingEndTick(130, 140)).toBe(158);
    expect(ACTION_CONTROL_END_TICK).toBeGreaterThanOrEqual(actionRecordingEndTick(130, 140));
  });
});
