import { describe, expect, it } from "vitest";
import type { GameSnapshot } from "@pressmake/protocol";
import {
  ACTION_CONTROL_END_TICK,
  SANDBOX_CONTROL_END_TICK,
  actionRecordingEndTick,
  describeInteractiveSnapshotDiff,
  describeMetricsDiff,
  IN_PAGE_ARM_RESTART_FN,
  IN_PAGE_DRAIN_RECORDER_FN,
  IN_PAGE_INSTALL_CONTACT_OBSERVER,
  IN_PAGE_TAKE_RESTART_FN,
  inPageInstallRecorder,
  restartCheckpoints,
  evaluateSameTickDifferential,
  evaluateRestartCleanliness,
  isNonDeterministicAudioAmplitudeKey,
  parseDrainedTrajectory,
  recoverGenericControlCoverage,
} from "./core-assertions.js";
import type { GestureAudioUnlockProof, HostAudioObservation } from "./representative-audio.js";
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

it("aligns automatic starts at the trusted gesture and keeps every post-start sample and failure", () => {
  let tick = 0;
  const host = Object.assign(new EventTarget(), {
    __PRESSMAKE__: { getSnapshot: () => makeSnapshot({}, tick) },
    __pmRecorderErrors: [] as string[],
    __pmSamples: [] as GameSnapshot[],
    __pmSampleNow() {},
    requestAnimationFrame() {},
  });
  new Function("window", inPageInstallRecorder("generic-interactive"))(host);
  host.__pmSampleNow();
  host.__pmRecorderErrors.push("bad boot frame");
  host.dispatchEvent(new Event("pointerdown"));
  expect(host.__pmSamples.map(s => s.tick)).toEqual([0]);
  const trusted = () => Object.defineProperty(new Event("pointerdown"), "isTrusted", { value: true });
  host.dispatchEvent(trusted());
  tick++;
  host.__pmSampleNow();
  host.dispatchEvent(trusted());
  tick++;
  host.__pmSampleNow();
  expect(host.__pmSamples.map(s => s.tick)).toEqual([1, 2]);
  expect(host.__pmRecorderErrors).toEqual(["bad boot frame"]);
});

it("binds reset to the first rollback after trusted input, independently of late scoring and replay", () => {
  const snap = (tick: number, score = 0) => makeSnapshot({
    score, hull: 3, maxHull: 3, playerX: 0, playerY: tick, ringsPassed: 0, boostCharge: 1, upgradeCount: 0,
  }, tick);
  const before = snap(40, 36), late = snap(45, 270);
  let current = before;
  let deliver: ((event: object) => void) | undefined;
  const host = Object.assign(new EventTarget(), {
    __PRESSMAKE__: { getSnapshot: () => current },
    __pmControlTrace: { onDelivery: (fn: typeof deliver) => { deliver = fn; } },
    requestAnimationFrame() {}, __pmSampleNow() {},
  });
  const run = (script: string) => new Function("window", "return " + script)(host);
  run(inPageInstallRecorder("action"));
  const check = (score: number, trusted = true, later = 270) => {
    current = before;
    run(IN_PAGE_ARM_RESTART_FN);
    deliver!({ code: "KeyR", isTrusted: trusted });
    current = snap(0, score);
    host.dispatchEvent(Object.defineProperty(new Event("keydown"), "isTrusted", { value: trusted }));
    current.metrics.score = 0;
    current = late;
    host.__pmSampleNow();
    const pair = restartCheckpoints(before, late, run(IN_PAGE_TAKE_RESTART_FN), "action");
    const control = parseDrainedTrajectory([snap(0), late, snap(46, 270)], []);
    const post = parseDrainedTrajectory([late, snap(46, later)], []);
    return evaluateRestartCleanliness(snap(0), pair.before, pair.after, control.points, post, 42, "arena");
  };
  expect(check(0).ok).toBe(true);
  expect(check(36).reason).toContain("got 36");
  expect(check(0, false).reason).toContain("got 270");
  expect(check(0, true, 306).reason).toContain("score diverged");
  const menu = { ...snap(0), phase: "menu" as const };
  expect(restartCheckpoints(before, late, { before, after: menu }, "action").after).toEqual(menu);
  const staleMenu = { ...snap(0, 36), phase: "menu" as const };
  expect(() => restartCheckpoints(before, staleMenu, { before, after: menu }, "action")).toThrow("Score changed");
  const replay = (samples: GameSnapshot[], liveTick = 8) => {
    current = before;
    run(IN_PAGE_ARM_RESTART_FN);
    deliver!({ code: "KeyR", isTrusted: true });
    for (current of [before, snap(0), ...samples]) host.__pmSampleNow();
    const pair = restartCheckpoints(before, current, run(IN_PAGE_TAKE_RESTART_FN), "action");
    const { samples: recorded, errors } = run(IN_PAGE_DRAIN_RECORDER_FN);
    const post = parseDrainedTrajectory(recorded, errors);
    expect(post.points[0]?.tick).toBe(0);
    const ctrl = parseDrainedTrajectory([snap(0), snap(2), snap(8), snap(9, 270), snap(10, 270)], []);
    return evaluateRestartCleanliness(snap(0), pair.before, pair.after, ctrl.points, { ...post, liveTick }, 42, "arena");
  };
  const queued = [snap(8), snap(9), snap(10, 270)];
  expect(replay(queued).ok).toBe(true);
  expect(replay([snap(2, 36), ...queued]).reason).toContain("score diverged at tick 2");
  expect(replay([snap(8), snap(9, 36), snap(10, 270)]).ok).toBe(false);
  expect(replay(queued, 10).reason).toContain("matchedDistinct=1");
  expect(() => restartCheckpoints(before, late, { before, after: { tick: 0 } }, "action")).toThrow();
  expect(() => restartCheckpoints(before, { ...late, seed: 7 }, { before, after: snap(0) }, "action")).toThrow();
  run(IN_PAGE_ARM_RESTART_FN);
  deliver!({ code: "KeyR", isTrusted: true });
  current = snap(NaN);
  host.__pmSampleNow();
  expect(() => run(IN_PAGE_TAKE_RESTART_FN)).toThrow("Invalid restart sample");
});

it("does not reject idle paints or credit a gesture for the same small projection change", () => {
  // Two real mobile projections at the same simulation tick, painted on different display frames.
  const sample = (tick: number, shifted: boolean, steering = false, kind = "vehicle") => ({
    ...makeSnapshot({ steering }, tick),
    objects: [{ objectId: "subject", sceneId: "arena", kind, label: "Subject",
      screenBounds: { x: shifted ? .2449 : .2505, y: .43, w: shifted ? .4782 : .4696, h: .19 } }],
  });
  const check = (before: GameSnapshot, after: GameSnapshot) => {
    const kind = before.objects[0]!.kind;
    return evaluateSameTickDifferential(
      parseDrainedTrajectory([sample(6, false, false, kind), sample(7, false, false, kind)], [], "generic-interactive"),
      parseDrainedTrajectory([before, after], [], "generic-interactive"),
      sample(1, false), sample(1, false), { tick: 6, recentEvents: [] }, "generic-interactive",
    );
  };
  expect(check(sample(6, true), sample(7, true, true)).ok).toBe(true);
  expect(check(sample(6, false), sample(7, true)).ok).toBe(false);
  expect(check(sample(6, true, true), sample(7, true, true)).ok).toBe(false);
  expect(check(sample(6, true, false, "camera"), sample(7, true, true, "camera")).ok).toBe(false);
});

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

  it("keeps gameplay strict when renderer workload and timing change at the same tick", () => {
    const state = { playerX: 10, playerY: 11, hp: 2, round: 3, score: 7, inputDown: true };
    const before = makeSnapshot({ ...state, drawCalls: 23, triangles: 8120, frameTimeP95Ms: 17 });
    const after = makeSnapshot({ ...state, drawCalls: 25, triangles: 7900, frameTimeP95Ms: 32 });
    expect(describeInteractiveSnapshotDiff(before, after)).toEqual([]);
    for (const [key, value] of Object.entries(state)) {
      const changed = makeSnapshot({ ...after.metrics, [key]: typeof value === "number" ? value + 0.001 : !value });
      expect(describeInteractiveSnapshotDiff(before, changed)).toEqual([expect.stringContaining("metric." + key)]);
    }
    expect(describeInteractiveSnapshotDiff(before, { ...after, phase: "menu" })).toHaveLength(1);
    for (const value of [false, -1, 0.5, NaN, "broken"]) {
      expect(describeMetricsDiff(before, makeSnapshot({ ...after.metrics, drawCalls: value }))).toHaveLength(1);
    }
    expect(describeMetricsDiff(makeSnapshot({ trianglesCollected: 0 }), makeSnapshot({ trianglesCollected: 1 }))).toHaveLength(1);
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
    expect(compare(beforeInput, makeSnapshot({
      ...inputAfter.metrics, audioUnlocked: true, audioContextState: "running", audioCueCount: 1, audioMuted: false,
    }, 9)).ok).toBe(false);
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

  it("projects verified retained audio unlock ONLY during restart cleanliness comparisons while rejecting cue, score, custom metric, mute, missing-key, and running->locked regressions", () => {
    const point = (s: GameSnapshot) => ({ tick: s.tick, x: 0, y: 0, boostCharge: 0, score: 0, recentEvents: [], snapshot: s });
    const coldLockedMetrics: GameSnapshot["metrics"] = {
      score: 0,
      soundStarted: false,
      audioMuted: true,
      audioUnlocked: false,
      audioContextState: "locked",
      audioCueCount: 0,
      audioOutputPeak: 0,
    };
    const unlockedPreResetEnd = makeSnapshot(
      {
        score: 0,
        soundStarted: true,
        audioMuted: false,
        audioUnlocked: true,
        audioContextState: "running",
        audioCueCount: 2,
        audioOutputPeak: 0.42,
      },
      120,
    );
    const validProof: GestureAudioUnlockProof = {
      verified: true,
      seed: 42,
      sceneId: "arena",
      deliveryTick: 20,
      matchedTicks: 3,
      initialContextState: "locked",
      initialMuted: true,
      unlockedContextState: "running",
      audioCueCount: 2,
      audioPeakDelta: 0.42,
      hostAudioPeak: 0.42,
      hostAudioMaxRms: 0.2,
      hostAudioActiveTriggers: 2,
      provenance: "pre_restart_gesture_unlock",
    };

    const ctrl = [point(makeSnapshot(coldLockedMetrics, 8)), point(makeSnapshot(coldLockedMetrics, 22))];
    const retainedPost = (overrides: Partial<GameSnapshot["metrics"]> = {}, tick = 22) =>
      makeSnapshot(
        {
          score: 0,
          soundStarted: false,
          audioMuted: false,
          audioUnlocked: true,
          audioContextState: "running",
          audioCueCount: 0,
          audioOutputPeak: 0.05,
          ...overrides,
        },
        tick,
      );

    for (const mode of ["generic-interactive", "sandbox-pointer"] as const) {
      const postPts = [point(retainedPost({}, 8)), point(retainedPost({}, 22))];
      // Without proof -> strictly fails!
      expect(
        evaluateRestartCleanliness(
          ctrl[0]!.snapshot,
          unlockedPreResetEnd,
          postPts[0]!.snapshot,
          ctrl,
          { points: postPts, violations: [] },
          42,
          "arena",
          mode,
        ).ok,
      ).toBe(false);

      // With verified proof -> passes for retained unlock!
      expect(
        evaluateRestartCleanliness(
          ctrl[0]!.snapshot,
          unlockedPreResetEnd,
          postPts[0]!.snapshot,
          ctrl,
          { points: postPts, violations: [] },
          42,
          "arena",
          mode,
          validProof,
        ).ok,
      ).toBe(true);

      // Clean relock matches cold verbatim and passes with or without proof
      const relockedPts = [point(makeSnapshot(coldLockedMetrics, 8)), point(makeSnapshot(coldLockedMetrics, 22))];
      expect(
        evaluateRestartCleanliness(
          ctrl[0]!.snapshot,
          unlockedPreResetEnd,
          relockedPts[0]!.snapshot,
          ctrl,
          { points: relockedPts, violations: [] },
          42,
          "arena",
          mode,
        ).ok,
      ).toBe(true);

      // Negative cases that MUST STILL FAIL even with validProof:
      for (const drift of [
        retainedPost({ inputHeld: true }),
        retainedPost({ playerMuted: true }),
        { ...retainedPost(), sceneId: "other" },
        { ...retainedPost(), objects: [{ objectId: "leaked", sceneId: "arena", kind: "actor", label: "Actor" }] },
      ]) {
        const result = evaluateRestartCleanliness(
          ctrl[0]!.snapshot, unlockedPreResetEnd, postPts[0]!.snapshot, ctrl,
          { points: [postPts[0]!, point(drift)], violations: [] }, 42, "arena", mode, validProof,
        );
        expect(result.ok, JSON.stringify(drift)).toBe(false);
      }
      expect(evaluateRestartCleanliness(
        ctrl[0]!.snapshot, unlockedPreResetEnd, retainedPost({}, unlockedPreResetEnd.tick), ctrl,
        { points: postPts, violations: [] }, 42, "arena", mode, validProof,
      ).ok).toBe(false);

      // 1. Non-reset audioCueCount
      expect(
        evaluateRestartCleanliness(
          ctrl[0]!.snapshot,
          unlockedPreResetEnd,
          postPts[0]!.snapshot,
          ctrl,
          { points: [point(retainedPost({ audioCueCount: 2 }, 8)), point(retainedPost({ audioCueCount: 2 }, 22))], violations: [] },
          42,
          "arena",
          mode,
          validProof,
        ).ok,
      ).toBe(false);

      // 2. Non-reset custom probe metric (soundStarted stayed true)
      expect(
        evaluateRestartCleanliness(
          ctrl[0]!.snapshot,
          unlockedPreResetEnd,
          postPts[0]!.snapshot,
          ctrl,
          { points: [point(retainedPost({ soundStarted: true }, 8)), point(retainedPost({ soundStarted: true }, 22))], violations: [] },
          42,
          "arena",
          mode,
          validProof,
        ).ok,
      ).toBe(false);

      // 3. Score leak
      expect(
        evaluateRestartCleanliness(
          ctrl[0]!.snapshot,
          unlockedPreResetEnd,
          retainedPost({ score: 10 }, 8),
          ctrl,
          { points: [point(retainedPost({ score: 10 }, 8)), point(retainedPost({ score: 10 }, 22))], violations: [] },
          42,
          "arena",
          mode,
          validProof,
        ).ok,
      ).toBe(false);

      // 4. Explicit mute after restart (audioMuted=true while running)
      expect(
        evaluateRestartCleanliness(
          ctrl[0]!.snapshot,
          unlockedPreResetEnd,
          postPts[0]!.snapshot,
          ctrl,
          { points: [point(retainedPost({ audioMuted: true }, 8)), point(retainedPost({ audioMuted: true }, 22))], violations: [] },
          42,
          "arena",
          mode,
          validProof,
        ).ok,
      ).toBe(false);

      // 5. Missing audio keys on postRestart
      const missingKeySnap = makeSnapshot({ score: 0, soundStarted: false, audioCueCount: 0 }, 22);
      expect(
        evaluateRestartCleanliness(
          ctrl[0]!.snapshot,
          unlockedPreResetEnd,
          postPts[0]!.snapshot,
          ctrl,
          { points: [point(retainedPost({}, 8)), point(missingKeySnap)], violations: [] },
          42,
          "arena",
          mode,
          validProof,
        ).ok,
      ).toBe(false);

      // 6. Muted pre-reset end invalidates retained-unlock proof
      const mutedPreResetEnd = makeSnapshot({ ...unlockedPreResetEnd.metrics, audioMuted: true }, 120);
      expect(
        evaluateRestartCleanliness(
          ctrl[0]!.snapshot,
          mutedPreResetEnd,
          postPts[0]!.snapshot,
          ctrl,
          { points: postPts, violations: [] },
          42,
          "arena",
          mode,
          validProof,
        ).ok,
      ).toBe(false);
    }

    // 7. running -> locked regression MUST FAIL even if validProof is passed
    const coldRunning = makeSnapshot(
      { score: 0, soundStarted: false, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 0 },
      22,
    );
    const regressedLocked = makeSnapshot(
      { score: 0, soundStarted: false, audioMuted: false, audioUnlocked: false, audioContextState: "locked", audioCueCount: 0 },
      22,
    );
    expect(
      evaluateRestartCleanliness(
        coldRunning,
        unlockedPreResetEnd,
        regressedLocked,
        [point(coldRunning)],
        { points: [point(regressedLocked)], violations: [] },
        42,
        "arena",
        "generic-interactive",
        validProof,
      ).ok,
    ).toBe(false);

    // 8. Generic comparator itself remains completely strict (no global audio ignore list!)
    expect(describeMetricsDiff(ctrl[1]!.snapshot, retainedPost({}, 22), undefined, "ctrl", "postRestart")).toEqual(
      expect.arrayContaining([
        expect.stringContaining("metric.audioContextState"),
        expect.stringContaining("metric.audioMuted"),
        expect.stringContaining("metric.audioUnlocked"),
      ]),
    );
  });

  it("propagates recovered idle host audio completeness in recoverGenericControlCoverage without inventing data on read failure", async () => {
    const mode = "generic-interactive";
    const start = makeSnapshot({ soundStarted: false, playerX: 0 }, 10);
    const active = parseDrainedTrajectory(
      [start, makeSnapshot({ soundStarted: true, playerX: 5 }, 11), makeSnapshot({ soundStarted: true, playerX: 10 }, 12)],
      [],
      mode,
    );
    const sparseControl = parseDrainedTrajectory([start], [], mode);
    const initialFail = evaluateSameTickDifferential(sparseControl, active, start, start, { tick: 10, recentEvents: [], snapshot: start }, mode);
    expect(initialFail.ok).toBe(false);

    const idleHost: HostAudioObservation = {
      contextsCreated: 0, contextStates: [], destinationConnections: 0,
      runningSamples: 0, renderedSeconds: 0, peak: 0, meanRms: 0, maxRms: 0, activeTriggers: 0,
    };
    const recoveredWithHost = await recoverGenericControlCoverage(
      initialFail, mode, sparseControl, active, start, start, { tick: 10, recentEvents: [], snapshot: start },
      async () => ({
        start,
        control: parseDrainedTrajectory([start, makeSnapshot({ soundStarted: false, playerX: 0 }, 11), makeSnapshot({ soundStarted: false, playerX: 0 }, 12)], [], mode),
        hostAudio: idleHost,
      }),
    );
    expect(recoveredWithHost.ok).toBe(true);
    expect(recoveredWithHost.recoveredIdleHostAudioComplete).toBe(true);
    expect(recoveredWithHost.recoveredIdleHostAudio).toEqual(idleHost);

    const recoveredMissingHost = await recoverGenericControlCoverage(
      initialFail, mode, sparseControl, active, start, start, { tick: 10, recentEvents: [], snapshot: start },
      async () => ({
        start,
        control: parseDrainedTrajectory([start, makeSnapshot({ soundStarted: false, playerX: 0 }, 11), makeSnapshot({ soundStarted: false, playerX: 0 }, 12)], [], mode),
        hostAudio: undefined,
      }),
    );
    expect(recoveredMissingHost.ok).toBe(true);
    expect(recoveredMissingHost.recoveredIdleHostAudioComplete).toBe(false);
    expect(recoveredMissingHost.recoveredIdleHostAudio).toBeUndefined();
  });
});
