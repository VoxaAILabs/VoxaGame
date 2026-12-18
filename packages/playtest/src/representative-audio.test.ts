import { expect, test } from "vitest";
import type { GameSnapshot } from "@pressmake/protocol";
import { parseDrainedTrajectory } from "./core-assertions.js";
import {
  assessHostAudio,
  HOST_AUDIO_SILENCE_PEAK,
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  mergeHostAudioObservations,
  observeRepresentativeAudio,
  parseHostAudioObservation,
  proveGestureAudioUnlock,
  type HostAudioObservation,
} from "./representative-audio.js";

const snapshot = (tick: number, cues: number, peak: number, done = false, muted = false): GameSnapshot => ({
  schemaVersion: 1, sceneId: "fixture", seed: 42, tick, phase: "playing", recentEvents: [], objects: [],
  metrics: { done, audioMuted: muted, audioUnlocked: true, audioContextState: "running",
    audioCueCount: cues, audioOutputPeak: peak },
});
const timeline = (...s: GameSnapshot[]) => parseDrainedTrajectory(s, [], "generic-interactive");
const metric = { name: "done", equals: true };
const delivery = { tick: 20, snapshot: snapshot(20, 1, .03), recentEvents: [] };
const active = timeline(snapshot(21, 2, .1, true), snapshot(22, 2, .4, true));
const idle = timeline(snapshot(20, 4, .01), snapshot(21, 4, .02), snapshot(22, 4, .03));

test("does not route a failed unlock proof through the already-running host fallback", () => {
  const locked = (tick: number): GameSnapshot => ({
    ...snapshot(tick, 0, 0),
    metrics: { done: false, audioMuted: false, audioUnlocked: false, audioContextState: "suspended" },
  });
  const cold = {
    contextsCreated: 1, contextStates: ["suspended"], destinationConnections: 1,
    runningSamples: 0, renderedSeconds: 0, peak: 0, meanRms: 0, maxRms: 0, activeTriggers: 0,
  };
  const input = {
    metric, active, delivery: { ...delivery, snapshot: locked(20) },
    idle: timeline(locked(20), locked(21), locked(22)),
    preInputHostAudio: cold, idleHostAudio: cold,
    hostAudio: { ...cold, contextStates: ["running"], runningSamples: 8, renderedSeconds: 0.2,
      peak: 0.32, meanRms: 0.05, maxRms: 0.1, activeTriggers: 1 },
  };
  expect(observeRepresentativeAudio(input)?.gestureUnlockProof?.verified).toBe(true);
  expect(observeRepresentativeAudio({ ...input, idleHostAudio: undefined })).toBeUndefined();
  expect(observeRepresentativeAudio({ ...input, preInputHostAudio: undefined })).toBeUndefined();
  expect(observeRepresentativeAudio({
    ...input, preInputHostAudio: { ...cold, runningSamples: 4, renderedSeconds: 0.1 },
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    ...input, active: timeline(snapshot(21, 2, .1, true), snapshot(21, 2, .4, true)),
  })).toBeUndefined();
  expect(observeRepresentativeAudio({ ...input, preResetEnd: null })).toBeUndefined();
  expect(parseHostAudioObservation({ ...cold, destinationConnections: undefined })).toBeUndefined();
  expect(parseHostAudioObservation({ ...cold, renderedSeconds: Number.NaN })).toBeUndefined();
});

test("an explicit mute at the end or beyond idle coverage blocks earlier running cues", () => {
  const mute = snapshot(23, 2, 0, true, true);
  expect(observeRepresentativeAudio({ metric, delivery, active, idle, preResetEnd: mute })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric, delivery, active: timeline(...active.points.map(p => p.snapshot), mute), idle,
  })).toBeUndefined();
});

test("attributes a puzzle reward sound to its native action, not starting cue counts or background levels", () => {
  const result = observeRepresentativeAudio({ metric, delivery, active, idle });
  expect(result).toMatchObject({ audioCueCount: 1, matchedTicks: 2 });
  expect(result?.audioPeakDelta).toBeCloseTo(.35);
});

test("rejects unmatched, muted or pre-input evidence and cues that also play in an idle game", () => {
  expect(observeRepresentativeAudio({
    metric, delivery, active, idle: timeline(snapshot(20, 4, .01), snapshot(21, 5, .02), snapshot(22, 5, .03)),
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric, delivery, active, idle: timeline(snapshot(21, 4, .02), snapshot(22, 4, .03)),
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(snapshot(21, 2, .3, true, true), snapshot(22, 2, .3, true, true)),
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(snapshot(19, 2, .3, true), snapshot(20, 2, .3, true)),
  })).toBeUndefined();
});

test("rejects unrelated audio and unique cues without an observed output rise", () => {
  expect(observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(snapshot(21, 2, .4), snapshot(22, 2, .4)),
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(snapshot(21, 2, .03, true), snapshot(22, 2, .04, true)),
  })).toBeUndefined();
});

test("does not penalize idle start-SFX decay and attributes immediate terminal completion cues", () => {
  const decayDelivery = { tick: 20, snapshot: snapshot(20, 1, .25), recentEvents: [] };
  const decayingIdle = timeline(snapshot(20, 1, .25), snapshot(21, 1, .05), snapshot(22, 1, 0));
  const risingActive = timeline(snapshot(21, 2, .35, true), snapshot(22, 2, .45, true));
  const decayResult = observeRepresentativeAudio({ metric, delivery: decayDelivery, active: risingActive, idle: decayingIdle });
  expect(decayResult).toMatchObject({ audioCueCount: 1, matchedTicks: 2 });
  expect(decayResult?.audioPeakDelta).toBeCloseTo(.2);

  const clearedAtDelivery: GameSnapshot = { ...snapshot(20, 2, .4, true), phase: "cleared" };
  const terminalResult = observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(clearedAtDelivery),
  });
  expect(terminalResult).toMatchObject({ audioCueCount: 1, matchedTicks: 1 });
  expect(terminalResult?.audioPeakDelta).toBeCloseTo(.37);
});

test("prefers host-measured AnalyserNode audio and flags silent self-reported audio", () => {
  const realHostAudio: HostAudioObservation = {
    contextsCreated: 1,
    contextStates: ["running"],
    destinationConnections: 2,
    runningSamples: 12,
    renderedSeconds: 0.45,
    peak: 0.28,
    meanRms: 0.08,
    maxRms: 0.19,
    activeTriggers: 2,
  };
  // Works even when the game omits audioCueCount/audioOutputPeak in snapshots if host observed real audio
  const noGameAudioSnap = (tick: number, done = false): GameSnapshot => ({
    schemaVersion: 1, sceneId: "fixture", seed: 42, tick, phase: "playing", recentEvents: [], objects: [],
    metrics: { done },
  });
  const hostPreferred = observeRepresentativeAudio({
    metric,
    delivery: { tick: 20, snapshot: noGameAudioSnap(20, false), recentEvents: [] },
    active: timeline(noGameAudioSnap(21, true), noGameAudioSnap(22, true)),
    idle: timeline(noGameAudioSnap(20, false), noGameAudioSnap(21, false), noGameAudioSnap(22, false)),
    hostAudio: realHostAudio,
  });
  expect(hostPreferred).toMatchObject({
    audioCueCount: 2,
    audioPeakDelta: 0.28,
    matchedTicks: 2,
    hostAudioVerified: true,
    hostAudioPeak: 0.28,
  });

  // Silent running AudioContext while game reports audioCueCount > 0 && audioPeakDelta > 0.05 -> discrepancy warning
  const silentHostAudio: HostAudioObservation = {
    contextsCreated: 1,
    contextStates: ["running"],
    destinationConnections: 1,
    runningSamples: 10,
    renderedSeconds: 0.35,
    peak: 0,
    meanRms: 0,
    maxRms: 0,
    activeTriggers: 0,
  };
  const faked = observeRepresentativeAudio({
    metric,
    delivery,
    active,
    idle,
    hostAudio: silentHostAudio,
  });
  expect(faked).toMatchObject({
    audioCueCount: 1,
    hostAudioVerified: false,
    hostAudioPeak: 0,
  });
  expect(faked?.hostAudioDiscrepancy).toMatch(/silent output/i);

  // No AudioContext created (silent unit test) -> no false-positive warning
  expect(assessHostAudio({ audioCueCount: 3, audioPeakDelta: 0.4 }, undefined)).toEqual({});
  expect(assessHostAudio({ audioCueCount: 3, audioPeakDelta: 0.4 }, { ...silentHostAudio, contextsCreated: 0 })).toEqual({});
  expect(assessHostAudio({ audioCueCount: 3, audioPeakDelta: 0.4 }, { ...silentHostAudio, runningSamples: 1, renderedSeconds: 0.01 })).toEqual({});
  expect(assessHostAudio({ audioCueCount: 3, audioPeakDelta: 0.4 }, { ...silentHostAudio, peak: HOST_AUDIO_SILENCE_PEAK })).toEqual({
    hostAudioVerified: true,
  });
  expect(parseHostAudioObservation(null)).toBeUndefined();
  expect(parseHostAudioObservation({ ...realHostAudio, contextStates: ["running", 123] })?.contextStates).toEqual(["running"]);
  expect(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN).toContain("__PRESSMAKE_HOST_AUDIO_PROBE__");
  expect(IN_PAGE_READ_HOST_AUDIO_PROBE_FN).toContain("__PRESSMAKE_HOST_AUDIO_PROBE__");
});

test("host audio probe retains wide-window peak across long main-thread stalls without fabricating silence", () => {
  const runProbeCase = (samplesByFftSize: Record<number, number>) => {
    const connected: unknown[] = [];
    class FakeAudioNode {
      context: FakeAudioContext;
      constructor(ctx: FakeAudioContext) {
        this.context = ctx;
      }
      connect(destination: unknown) {
        connected.push(destination);
        return destination;
      }
      disconnect() {}
    }
    class FakeAnalyserNode extends FakeAudioNode {
      fftSize = 2048;
      getFloatTimeDomainData(buf: Float32Array) {
        buf.fill(0);
        const val = samplesByFftSize[this.fftSize] ?? 0;
        if (val !== 0) buf[0] = val;
      }
    }
    class FakeAudioContext {
      state = "running";
      currentTime = 0.5;
      destination: FakeAudioNode;
      constructor() {
        this.destination = new FakeAudioNode(this);
      }
      createAnalyser() {
        return new FakeAnalyserNode(this);
      }
    }
    const fakeWindow: Record<string, unknown> = {
      AudioNode: FakeAudioNode,
      AnalyserNode: FakeAnalyserNode,
      BaseAudioContext: FakeAudioContext,
      AudioContext: FakeAudioContext,
      setInterval: () => 0,
    };
    const install = new Function("window", IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN) as (w: Record<string, unknown>) => void;
    install(fakeWindow);
    const Ctor = fakeWindow.AudioContext as typeof FakeAudioContext;
    const ctx = new Ctor();
    const gain = new FakeAudioNode(ctx);
    gain.connect(ctx.destination);
    const probe = fakeWindow.__PRESSMAKE_HOST_AUDIO_PROBE__ as { read: () => HostAudioObservation };
    return { reading: probe.read(), connectedCount: connected.length };
  };

  // Short 42.7ms window decayed to 0.02 during a SwiftShader stall, while 32768-sample audio-thread buffer kept 0.42 peak.
  const stalled = runProbeCase({ 2048: 0.02, 32768: 0.42 });
  expect(stalled.connectedCount).toBe(3); // destination + 2048 analyser + 32768 peakAnalyser
  expect(stalled.reading.peak).toBeCloseTo(0.42, 5);
  expect(stalled.reading.activeTriggers).toBe(1);

  // Silent / muted audio still reports exact zero peak and zero triggers.
  const silent = runProbeCase({ 2048: 0, 32768: 0 });
  expect(silent.reading.peak).toBe(0);
  expect(silent.reading.activeTriggers).toBe(0);
});

test("proves pre-restart gesture unlock from locked/suspended baselines and rejects muted, silent, missing, or idle-only audio", () => {
  const mkSnap = (
    tick: number,
    overrides: Partial<GameSnapshot["metrics"]>,
    phase: GameSnapshot["phase"] = "playing",
    extra?: Partial<Pick<GameSnapshot, "seed" | "sceneId">>,
  ): GameSnapshot => ({
    schemaVersion: 1,
    sceneId: extra?.sceneId ?? "storm",
    seed: extra?.seed ?? 42,
    tick,
    phase,
    recentEvents: [],
    objects: [],
    metrics: {
      soundStarted: false,
      audioMuted: true,
      audioUnlocked: false,
      audioContextState: "locked",
      audioCueCount: 0,
      audioOutputPeak: 0,
      ...overrides,
    },
  });
  const soundMetric = { name: "soundStarted", equals: true };
  const neverUnlockedHost: HostAudioObservation = {
    contextsCreated: 0,
    contextStates: [],
    destinationConnections: 0,
    runningSamples: 0,
    renderedSeconds: 0,
    peak: 0,
    meanRms: 0,
    maxRms: 0,
    activeTriggers: 0,
  };
  const suspendedNeverRanHost: HostAudioObservation = {
    ...neverUnlockedHost,
    contextsCreated: 1,
    contextStates: ["suspended"],
    destinationConnections: 1,
  };
  const audibleUnlockedHost: HostAudioObservation = {
    contextsCreated: 1,
    contextStates: ["running"],
    destinationConnections: 2,
    runningSamples: 12,
    renderedSeconds: 0.4,
    peak: 0.36,
    meanRms: 0.09,
    maxRms: 0.21,
    activeTriggers: 2,
  };

  // 1. Locked with initial pre-lock mute -> gesture unlocks -> verified proof with provenance
  const lockedDelivery = { tick: 20, snapshot: mkSnap(20, {}), recentEvents: [] };
  const lockedIdle = timeline(mkSnap(20, {}), mkSnap(21, {}), mkSnap(22, {}), mkSnap(23, {}));
  const unlockedActive = timeline(
    mkSnap(21, { soundStarted: true, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 1, audioOutputPeak: 0.28 }),
    mkSnap(22, { soundStarted: true, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioOutputPeak: 0.36 }),
  );
  const lockedProof = proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: unlockedActive,
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: audibleUnlockedHost,
    preResetEnd: unlockedActive.points[1]!.snapshot,
  });
  expect(lockedProof).toMatchObject({
    verified: true,
    seed: 42,
    sceneId: "storm",
    deliveryTick: 20,
    matchedTicks: 2,
    initialContextState: "locked",
    initialMuted: true,
    unlockedContextState: "running",
    audioCueCount: 2,
    audioPeakDelta: 0.36,
    hostAudioPeak: 0.36,
    hostAudioActiveTriggers: 2,
    provenance: "pre_restart_gesture_unlock",
  });
  const obs = observeRepresentativeAudio({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: unlockedActive,
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: audibleUnlockedHost,
    preResetEnd: unlockedActive.points[1]!.snapshot,
  });
  expect(obs).toMatchObject({
    provenance: "pre_restart_gesture_unlock",
    hostAudioVerified: true,
    audioCueCount: 2,
    audioPeakDelta: 0.36,
    gestureUnlockProof: lockedProof,
  });

  // 2. Suspended WITH corroborating never-unlocked evidence (audioUnlocked=false + zero runningSamples) -> succeeds
  const suspendedDelivery = {
    tick: 20,
    snapshot: mkSnap(20, { audioContextState: "suspended", audioMuted: false }),
    recentEvents: [],
  };
  const suspendedIdle = timeline(
    mkSnap(20, { audioContextState: "suspended", audioMuted: false }),
    mkSnap(21, { audioContextState: "suspended", audioMuted: false }),
    mkSnap(22, { audioContextState: "suspended", audioMuted: false }),
  );
  const suspendedProof = proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: suspendedDelivery,
    active: unlockedActive,
    idle: suspendedIdle,
    preInputHostAudio: suspendedNeverRanHost,
    idleHostAudio: suspendedNeverRanHost,
    hostAudio: audibleUnlockedHost,
  });
  expect(suspendedProof).toMatchObject({
    verified: true,
    initialContextState: "suspended",
    initialMuted: false,
  });

  // 3. Suspended WITHOUT corroborating never-unlocked evidence -> rejected
  // 3a. audioUnlocked=true on suspended context
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: { tick: 20, snapshot: mkSnap(20, { audioContextState: "suspended", audioUnlocked: true, audioMuted: false }), recentEvents: [] },
    active: unlockedActive,
    idle: timeline(
      mkSnap(20, { audioContextState: "suspended", audioUnlocked: true, audioMuted: false }),
      mkSnap(21, { audioContextState: "suspended", audioUnlocked: true, audioMuted: false }),
      mkSnap(22, { audioContextState: "suspended", audioUnlocked: true, audioMuted: false }),
    ),
    preInputHostAudio: suspendedNeverRanHost,
    idleHostAudio: suspendedNeverRanHost,
    hostAudio: audibleUnlockedHost,
  })).toBeUndefined();
  // 3b. Previously ran before suspension (runningSamples > 0 in preInputHostAudio)
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: suspendedDelivery,
    active: unlockedActive,
    idle: suspendedIdle,
    preInputHostAudio: { ...suspendedNeverRanHost, runningSamples: 2, renderedSeconds: 0.05 },
    idleHostAudio: suspendedNeverRanHost,
    hostAudio: audibleUnlockedHost,
  })).toBeUndefined();

  // 4. Running-but-user-muted context -> strictly rejected (NOT an initially locked context)
  const runningMutedDelivery = {
    tick: 20,
    snapshot: mkSnap(20, { audioContextState: "running", audioUnlocked: true, audioMuted: true }),
    recentEvents: [],
  };
  const runningMutedIdle = timeline(
    mkSnap(20, { audioContextState: "running", audioUnlocked: true, audioMuted: true }),
    mkSnap(21, { audioContextState: "running", audioUnlocked: true, audioMuted: true }),
    mkSnap(22, { audioContextState: "running", audioUnlocked: true, audioMuted: true }),
  );
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: runningMutedDelivery,
    active: unlockedActive,
    idle: runningMutedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: audibleUnlockedHost,
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric: soundMetric,
    delivery: runningMutedDelivery,
    active: unlockedActive,
    idle: runningMutedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: audibleUnlockedHost,
  })).toBeUndefined();

  // 5. Explicit mute AFTER unlock (either in active trajectory or in preResetEnd) -> rejected
  const mutedAfterUnlock = timeline(
    mkSnap(21, { soundStarted: true, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 1, audioOutputPeak: 0.25 }),
    mkSnap(22, { soundStarted: true, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioOutputPeak: 0.3 }),
    mkSnap(23, { soundStarted: true, audioMuted: true, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioOutputPeak: 0 }),
  );
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: mutedAfterUnlock,
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: audibleUnlockedHost,
  })).toBeUndefined();
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: unlockedActive,
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: audibleUnlockedHost,
    preResetEnd: mkSnap(24, { soundStarted: true, audioMuted: true, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioOutputPeak: 0 }),
  })).toBeUndefined();

  // 6. Silent host graph -> no gesture proof AND preserves host-proven silence discrepancy!
  const silentRunningHost: HostAudioObservation = {
    contextsCreated: 1,
    contextStates: ["running"],
    destinationConnections: 1,
    runningSamples: 12,
    renderedSeconds: 0.4,
    peak: 0,
    meanRms: 0,
    maxRms: 0,
    activeTriggers: 0,
  };
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: unlockedActive,
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: silentRunningHost,
  })).toBeUndefined();
  const silentDiscrepancy = observeRepresentativeAudio({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: unlockedActive,
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: silentRunningHost,
  });
  expect(silentDiscrepancy).toMatchObject({
    hostAudioVerified: false,
    hostAudioDiscrepancy: expect.stringMatching(/silent output/i),
  });
  expect(silentDiscrepancy?.gestureUnlockProof).toBeUndefined();

  // 7. Disconnected host graph (destinationConnections === 0) and missing host data -> rejected
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: unlockedActive,
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: { ...audibleUnlockedHost, destinationConnections: 0 },
  })).toBeUndefined();
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: unlockedActive,
    idle: lockedIdle,
    preInputHostAudio: undefined,
    idleHostAudio: neverUnlockedHost,
    hostAudio: audibleUnlockedHost,
  })).toBeUndefined();
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: unlockedActive,
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: undefined,
    hostAudio: audibleUnlockedHost,
  })).toBeUndefined();

  // 8. Idle-only music -> rejected in BOTH gesture-unlock and already-running paths!
  const bgmHost: HostAudioObservation = {
    contextsCreated: 1,
    contextStates: ["running"],
    destinationConnections: 1,
    runningSamples: 20,
    renderedSeconds: 0.6,
    peak: 0.3,
    meanRms: 0.1,
    maxRms: 0.15,
    activeTriggers: 1,
  };
  expect(proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: unlockedActive,
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: bgmHost,
    hostAudio: bgmHost,
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric,
    delivery: { tick: 20, snapshot: snapshot(20, 1, 0.2), recentEvents: [] },
    active: timeline(snapshot(21, 1, 0.2, true), snapshot(22, 1, 0.2, true)),
    idle: timeline(snapshot(20, 1, 0.2), snapshot(21, 1, 0.2), snapshot(22, 1, 0.2)),
    preInputHostAudio: bgmHost,
    idleHostAudio: bgmHost,
    hostAudio: bgmHost,
  })).toBeUndefined();

  // 9. Terminal action tick on gesture unlock (1 matched tick at delivery.tick) -> succeeds
  const terminalCleared = mkSnap(
    20,
    { soundStarted: true, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 1, audioOutputPeak: 0.35 },
    "cleared",
  );
  const terminalProof = proveGestureAudioUnlock({
    metric: soundMetric,
    delivery: lockedDelivery,
    active: timeline(terminalCleared),
    idle: lockedIdle,
    preInputHostAudio: neverUnlockedHost,
    idleHostAudio: neverUnlockedHost,
    hostAudio: audibleUnlockedHost,
    preResetEnd: terminalCleared,
  });
  expect(terminalProof).toMatchObject({ verified: true, matchedTicks: 1 });

  // 10. mergeHostAudioObservations takes conservative max and refuses missing observations
  expect(mergeHostAudioObservations(neverUnlockedHost, bgmHost)).toMatchObject({
    peak: 0.3,
    activeTriggers: 1,
    runningSamples: 20,
    contextStates: ["running"],
  });
  expect(mergeHostAudioObservations(neverUnlockedHost, undefined)).toBeUndefined();
});
