import type { ExperienceProbe, GameSnapshot } from "@pressmake/protocol";
import { reviewClockScript } from "./review-audio.js";
import type { DrainedTrajectory, InputDeliveryBoundary } from "./assertion-primitives.js";

export type RepresentativeAudioProvenance = "pre_restart_gesture_unlock" | "representative_action";

export interface GestureAudioUnlockProof {
  readonly verified: true;
  readonly seed: number;
  readonly sceneId: string;
  readonly deliveryTick: number;
  readonly matchedTicks: number;
  readonly initialContextState: "locked" | "suspended";
  readonly initialMuted: boolean;
  readonly unlockedContextState: "running";
  readonly audioCueCount: number;
  readonly audioPeakDelta: number;
  readonly hostAudioPeak: number;
  readonly hostAudioMaxRms: number;
  readonly hostAudioActiveTriggers: number;
  readonly provenance: "pre_restart_gesture_unlock";
}

export interface GestureAudioUnlockInput {
  metric: NonNullable<ExperienceProbe["metric"]>;
  delivery: InputDeliveryBoundary | null;
  active: DrainedTrajectory;
  idle: DrainedTrajectory;
  preInputHostAudio?: HostAudioObservation | undefined;
  hostAudio?: HostAudioObservation | undefined;
  idleHostAudio?: HostAudioObservation | undefined;
  preResetEnd?: GameSnapshot | null | undefined;
}

export interface RepresentativeAudio {
  audioCueCount: number;
  audioPeakDelta: number;
  matchedTicks: number;
  hostAudioVerified?: boolean | undefined;
  hostAudioDiscrepancy?: string | undefined;
  hostAudioPeak?: number | undefined;
  hostAudioMaxRms?: number | undefined;
  hostAudioActiveTriggers?: number | undefined;
  provenance?: RepresentativeAudioProvenance | undefined;
  gestureUnlockProof?: GestureAudioUnlockProof | undefined;
}

function isValidOptionalAudioNumbers(metrics: GameSnapshot["metrics"]): boolean {
  if (Object.hasOwn(metrics, "audioCueCount") && metrics.audioCueCount !== undefined) {
    const cues = metrics.audioCueCount;
    if (typeof cues !== "number" || !Number.isSafeInteger(cues) || cues < 0) return false;
  }
  if (Object.hasOwn(metrics, "audioOutputPeak") && metrics.audioOutputPeak !== undefined) {
    const peak = metrics.audioOutputPeak;
    if (typeof peak !== "number" || !Number.isFinite(peak) || peak < 0 || peak > 2) return false;
  }
  return true;
}

function readLockedAudioBaseline(
  s: GameSnapshot,
): { contextState: "locked" | "suspended"; muted: boolean; cues?: number | undefined; peak?: number | undefined } | undefined {
  if (s.phase !== "playing") return undefined;
  const { audioUnlocked, audioContextState, audioMuted, audioCueCount, audioOutputPeak } = s.metrics;
  if (audioUnlocked !== false) return undefined;
  if (audioContextState !== "locked" && audioContextState !== "suspended") return undefined;
  if (typeof audioMuted !== "boolean") return undefined;
  if (!isValidOptionalAudioNumbers(s.metrics)) return undefined;
  return {
    contextState: audioContextState,
    muted: audioMuted,
    ...(typeof audioCueCount === "number" ? { cues: audioCueCount } : {}),
    ...(typeof audioOutputPeak === "number" ? { peak: audioOutputPeak } : {}),
  };
}

function readCoherentUnlockedAudio(
  s: GameSnapshot,
): { cues?: number | undefined; peak?: number | undefined } | undefined {
  if (s.phase !== "playing" && s.phase !== "cleared" && s.phase !== "failed") return undefined;
  const { audioUnlocked, audioContextState, audioMuted, audioCueCount, audioOutputPeak } = s.metrics;
  if (audioUnlocked !== true || audioContextState !== "running" || audioMuted !== false) return undefined;
  if (!isValidOptionalAudioNumbers(s.metrics)) return undefined;
  return {
    ...(typeof audioCueCount === "number" ? { cues: audioCueCount } : {}),
    ...(typeof audioOutputPeak === "number" ? { peak: audioOutputPeak } : {}),
  };
}

function isNeverUnlockedHostObservation(
  host: HostAudioObservation | undefined,
  contextState: "locked" | "suspended",
): host is HostAudioObservation {
  if (!host) return false;
  if (host.peak >= HOST_AUDIO_SILENCE_PEAK || host.activeTriggers > 0) return false;
  // A locked game may have an unused shell context. Suspension additionally requires
  // corroboration that the context has never run, even if it has no destination yet.
  if (contextState === "locked" && host.destinationConnections === 0) return true;
  return (
    host.runningSamples === 0 &&
    host.renderedSeconds === 0 &&
    !host.contextStates.includes("running")
  );
}

function matchesAudioRun(input: GestureAudioUnlockInput, start: GameSnapshot): boolean {
  if (!Number.isSafeInteger(start.tick) || start.tick < 0 || start.tick !== input.delivery?.tick ||
      !Array.isArray(input.delivery.recentEvents) || !input.delivery.recentEvents.every(e => typeof e === "string") ||
      input.active.violations.length || input.idle.violations.length) return false;
  const sameRun = (s: GameSnapshot) => s.seed === start.seed && s.sceneId === start.sceneId;
  for (const { points } of [input.active, input.idle]) {
    let previousTick = -1;
    for (const { tick, snapshot } of points) {
      if (!sameRun(snapshot) || tick !== snapshot.tick || tick < previousTick) return false;
      previousTick = tick;
    }
  }
  // A failed final read in a runner cannot validate a stale action snapshot.
  const end = input.preResetEnd;
  return end === undefined || (end !== null && sameRun(end) && end.tick >= (input.active.points.at(-1)?.tick ?? start.tick));
}

/**
 * Conservatively combines host audio observations across merged independent idle runs
 * (taking the maximum observed idle activity). Returns undefined if any observation is missing
 * so a read-only observation failure can never invent positive proof.
 */
export function mergeHostAudioObservations(
  ...observations: readonly (HostAudioObservation | undefined)[]
): HostAudioObservation | undefined {
  if (observations.length === 0) return undefined;
  const valid: HostAudioObservation[] = [];
  for (const obs of observations) {
    if (!obs) return undefined;
    valid.push(obs);
  }
  const first = valid[0]!;
  if (valid.length === 1) return first;
  const states = new Set<string>();
  let contextsCreated = first.contextsCreated;
  let destinationConnections = first.destinationConnections;
  let runningSamples = first.runningSamples;
  let renderedSeconds = first.renderedSeconds;
  let peak = first.peak;
  let meanRms = first.meanRms;
  let maxRms = first.maxRms;
  let activeTriggers = first.activeTriggers;
  for (const obs of valid) {
    for (const s of obs.contextStates) states.add(s);
    contextsCreated = Math.max(contextsCreated, obs.contextsCreated);
    destinationConnections = Math.max(destinationConnections, obs.destinationConnections);
    runningSamples = Math.max(runningSamples, obs.runningSamples);
    renderedSeconds = Math.max(renderedSeconds, obs.renderedSeconds);
    peak = Math.max(peak, obs.peak);
    meanRms = Math.max(meanRms, obs.meanRms);
    maxRms = Math.max(maxRms, obs.maxRms);
    activeTriggers = Math.max(activeTriggers, obs.activeTriggers);
  }
  return {
    contextsCreated,
    contextStates: [...states].slice(0, 16),
    destinationConnections,
    runningSamples,
    renderedSeconds,
    peak,
    meanRms,
    maxRms,
    activeTriggers,
  };
}

/**
 * Shared proof that a trusted user gesture unlocked an initially locked/never-unlocked audio context,
 * transitioned the declared representative metric away from independent idle control, maintained
 * coherent unlocked/running/unmuted state through the pre-reset window, and produced new audible
 * waveform activity on a connected host audio graph above both pre-input and idle baselines.
 */
export function proveGestureAudioUnlock(input: GestureAudioUnlockInput): GestureAudioUnlockProof | undefined {
  const start = input.delivery?.snapshot;
  const { name, equals } = input.metric;
  if (
    !input.delivery ||
    !start ||
    start.phase !== "playing" ||
    !matchesAudioRun(input, start) ||
    !Object.hasOwn(start.metrics, name) ||
    typeof start.metrics[name] !== typeof equals ||
    start.metrics[name] === equals ||
    input.active.points.length === 0 ||
    input.idle.points.length === 0
  ) {
    return undefined;
  }

  const startBaseline = readLockedAudioBaseline(start);
  if (!startBaseline) return undefined;

  const idleByTick = new Map<number, GameSnapshot>();
  for (const point of input.idle.points) {
    if (point.tick >= start.tick) {
      if (point.snapshot.metrics.audioUnlocked === true || point.snapshot.metrics.audioContextState === "running") {
        return undefined;
      }
    }
    idleByTick.set(point.tick, point.snapshot);
  }

  const idleStart = idleByTick.get(start.tick);
  if (
    !idleStart ||
    idleStart.phase !== "playing" ||
    idleStart.seed !== start.seed ||
    idleStart.sceneId !== start.sceneId ||
    !Object.hasOwn(idleStart.metrics, name) ||
    typeof idleStart.metrics[name] !== typeof equals ||
    idleStart.metrics[name] === equals
  ) {
    return undefined;
  }
  const idleBaseline = readLockedAudioBaseline(idleStart);
  if (
    !idleBaseline ||
    idleBaseline.contextState !== startBaseline.contextState ||
    idleBaseline.muted !== startBaseline.muted
  ) {
    return undefined;
  }

  const host = input.hostAudio;
  const preInput = input.preInputHostAudio;
  const idleHost = input.idleHostAudio;
  if (!host || !isNeverUnlockedHostObservation(preInput, startBaseline.contextState) ||
      !isNeverUnlockedHostObservation(idleHost, idleBaseline.contextState)) {
    return undefined;
  }
  if (
    host.contextsCreated <= 0 ||
    host.destinationConnections <= 0 ||
    host.runningSamples - preInput.runningSamples < HOST_AUDIO_MIN_RUNNING_SAMPLES ||
    host.renderedSeconds - preInput.renderedSeconds < HOST_AUDIO_MIN_RENDERED_SECONDS ||
    !host.contextStates.includes("running") ||
    host.peak < HOST_AUDIO_SILENCE_PEAK
  ) {
    return undefined;
  }
  const baselinePeak = Math.max(preInput.peak, idleHost.peak);
  const baselineTriggers = Math.max(preInput.activeTriggers, idleHost.activeTriggers);
  const hostPeakDelta = Math.max(0, host.peak - baselinePeak);
  const newTriggers = Math.max(0, host.activeTriggers - baselineTriggers);
  if (hostPeakDelta < HOST_AUDIO_SILENCE_PEAK || newTriggers <= 0) {
    return undefined;
  }

  let sawUnlocked = false;
  const matched = new Set<number>();
  let actionObserved = false;
  let terminalActionObserved = false;
  let lastPostDeliverySnapshot: GameSnapshot | undefined;

  for (const point of input.active.points) {
    const isTerminalTransition = point.snapshot.phase === "cleared" || point.snapshot.phase === "failed";
    if (point.tick < start.tick || (point.tick === start.tick && !isTerminalTransition)) continue;
    lastPostDeliverySnapshot = point.snapshot;

    const unlocked = readCoherentUnlockedAudio(point.snapshot);
    if (!sawUnlocked) {
      if (unlocked) {
        if (startBaseline.cues !== undefined && unlocked.cues !== undefined && unlocked.cues < startBaseline.cues) {
          return undefined;
        }
        sawUnlocked = true;
      } else {
        const stillLocked = readLockedAudioBaseline(point.snapshot);
        if (
          !stillLocked ||
          stillLocked.contextState !== startBaseline.contextState ||
          stillLocked.muted !== startBaseline.muted
        ) {
          return undefined;
        }
      }
    } else {
      if (!unlocked) return undefined;
      if (startBaseline.cues !== undefined && unlocked.cues !== undefined && unlocked.cues < startBaseline.cues) {
        return undefined;
      }
    }

    if (!sawUnlocked) continue;
    const control = idleByTick.get(point.tick);
    if (
      !control ||
      control.phase !== "playing" ||
      !Object.hasOwn(control.metrics, name) ||
      typeof control.metrics[name] !== typeof equals ||
      control.metrics[name] === equals
    ) {
      continue;
    }
    const controlLocked = readLockedAudioBaseline(control);
    if (
      !controlLocked ||
      controlLocked.contextState !== idleBaseline.contextState ||
      controlLocked.muted !== idleBaseline.muted
    ) {
      continue;
    }
    matched.add(point.tick);
    if (point.snapshot.metrics[name] === equals) {
      actionObserved = true;
      if (isTerminalTransition) terminalActionObserved = true;
    }
  }

  if (input.preResetEnd) {
    if (input.preResetEnd.seed !== start.seed || input.preResetEnd.sceneId !== start.sceneId) {
      return undefined;
    }
    const preResetUnlocked = readCoherentUnlockedAudio(input.preResetEnd);
    if (!preResetUnlocked) return undefined;
    if (startBaseline.cues !== undefined && preResetUnlocked.cues !== undefined && preResetUnlocked.cues < startBaseline.cues) {
      return undefined;
    }
  }

  const minMatchedTicks = terminalActionObserved ? 1 : 2;
  const matchedTicks = matched.size;
  if (!sawUnlocked || !actionObserved || matchedTicks < minMatchedTicks || !lastPostDeliverySnapshot) {
    return undefined;
  }
  if (!readCoherentUnlockedAudio(lastPostDeliverySnapshot)) return undefined;

  return {
    verified: true,
    seed: start.seed,
    sceneId: start.sceneId,
    deliveryTick: start.tick,
    matchedTicks,
    initialContextState: startBaseline.contextState,
    initialMuted: startBaseline.muted,
    unlockedContextState: "running",
    audioCueCount: newTriggers,
    audioPeakDelta: Number(hostPeakDelta.toFixed(6)),
    hostAudioPeak: host.peak,
    hostAudioMaxRms: host.maxRms,
    hostAudioActiveTriggers: host.activeTriggers,
    provenance: "pre_restart_gesture_unlock",
  };
}

/** Attribute feedback to a verified gameplay action, not start music or background timers.
 * Used when generic movement lacks a cue (e.g. turning a handle or solving a puzzle).
 * Only compare live, unmuted samples against a separate no-input run at the same game ticks. */
export function observeRepresentativeAudio(input: {
  metric: NonNullable<ExperienceProbe["metric"]>;
  delivery: InputDeliveryBoundary | null;
  active: DrainedTrajectory;
  idle: DrainedTrajectory;
  preInputHostAudio?: HostAudioObservation | undefined;
  hostAudio?: HostAudioObservation | undefined;
  idleHostAudio?: HostAudioObservation | undefined;
  preResetEnd?: GameSnapshot | null | undefined;
}): RepresentativeAudio | undefined {
  const gestureUnlockProof = proveGestureAudioUnlock(input);
  if (gestureUnlockProof) {
    return {
      audioCueCount: gestureUnlockProof.audioCueCount,
      audioPeakDelta: gestureUnlockProof.audioPeakDelta,
      matchedTicks: gestureUnlockProof.matchedTicks,
      hostAudioVerified: true,
      hostAudioPeak: gestureUnlockProof.hostAudioPeak,
      hostAudioMaxRms: gestureUnlockProof.hostAudioMaxRms,
      hostAudioActiveTriggers: gestureUnlockProof.hostAudioActiveTriggers,
      provenance: gestureUnlockProof.provenance,
      gestureUnlockProof,
    };
  }

  const start = input.delivery?.snapshot;
  const { name, equals } = input.metric;
  if (!start || start.phase !== "playing" || !matchesAudioRun(input, start) ||
      typeof start.metrics[name] !== typeof equals || start.metrics[name] === equals) return;
  function read(s: GameSnapshot) {
    const { audioMuted, audioUnlocked, audioContextState, audioCueCount, audioOutputPeak } = s.metrics;
    if (s.phase !== "playing" && s.phase !== "cleared" && s.phase !== "failed") return;
    if (s.seed !== start!.seed || s.sceneId !== start!.sceneId || audioMuted !== false ||
        audioUnlocked !== true || audioContextState !== "running" ||
        typeof audioCueCount !== "number" || !Number.isSafeInteger(audioCueCount) || audioCueCount < 0 ||
        typeof audioOutputPeak !== "number" || !Number.isFinite(audioOutputPeak) ||
        audioOutputPeak < 0 || audioOutputPeak > 2) return;
    return { cues: audioCueCount, peak: audioOutputPeak };
  }
  const host = input.hostAudio;
  const hostMeasured = Boolean(
    host && host.contextsCreated > 0 && host.runningSamples >= HOST_AUDIO_MIN_RUNNING_SAMPLES &&
    host.renderedSeconds >= HOST_AUDIO_MIN_RENDERED_SECONDS,
  );
  const hostAudible = Boolean(hostMeasured && host && host.destinationConnections > 0 && host.peak >= HOST_AUDIO_SILENCE_PEAK);
  const idle = new Map(input.idle.points.map(p => [p.tick, p.snapshot]));
  const idleStart = idle.get(start.tick);
  if (!idleStart || idleStart.phase !== "playing" ||
      typeof idleStart.metrics[name] !== typeof equals || idleStart.metrics[name] === equals) return;

  // Preserve host-proven silence discrepancy even when an initially locked game falsely claims
  // post-gesture cues while its rendered audio graph stays silent.
  const lockedStart = readLockedAudioBaseline(start);
  const lockedIdleStart = readLockedAudioBaseline(idleStart);
  if (lockedStart && lockedIdleStart && hostMeasured && host && host.peak < HOST_AUDIO_SILENCE_PEAK) {
    let lockedMatched = 0;
    let lockedCueExcess = 0;
    let lockedPeakExcess = 0;
    let lockedActionObserved = false;
    let lockedTerminal = false;
    const baseCues = lockedStart.cues ?? 0;
    const basePeak = lockedStart.peak ?? 0;
    for (const point of input.active.points) {
      const isTerminal = point.snapshot.phase === "cleared" || point.snapshot.phase === "failed";
      if (point.tick < start.tick || (point.tick === start.tick && !isTerminal)) continue;
      const control = idle.get(point.tick);
      if (!control || control.phase !== "playing" || typeof control.metrics[name] !== typeof equals ||
          control.metrics[name] === equals) continue;
      if (point.snapshot.seed !== start.seed || point.snapshot.sceneId !== start.sceneId ||
          control.seed !== start.seed || control.sceneId !== start.sceneId) continue;
      const a = read(point.snapshot);
      if (!a || a.cues < baseCues) continue;
      lockedMatched++;
      const cues = a.cues - baseCues;
      if (point.snapshot.metrics[name] === equals) {
        lockedActionObserved = true;
        if (isTerminal) lockedTerminal = true;
        lockedCueExcess = Math.max(lockedCueExcess, cues);
      }
      if (cues > 0) {
        lockedPeakExcess = Math.max(lockedPeakExcess, Math.max(0, a.peak - basePeak));
      }
    }
    if (lockedActionObserved && lockedMatched >= (lockedTerminal ? 1 : 2) && lockedCueExcess > 0 && lockedPeakExcess > 0) {
      const verdict = assessHostAudio({ audioCueCount: lockedCueExcess, audioPeakDelta: lockedPeakExcess }, host);
      if (verdict.hostAudioVerified === false && verdict.discrepancy) {
        return {
          audioCueCount: lockedCueExcess,
          audioPeakDelta: lockedPeakExcess,
          matchedTicks: lockedMatched,
          hostAudioVerified: false,
          hostAudioDiscrepancy: verdict.discrepancy,
          hostAudioPeak: host.peak,
          hostAudioMaxRms: host.maxRms,
          hostAudioActiveTriggers: host.activeTriggers,
        };
      }
    }
  }

  // A failed unlock proof cannot fall through to the host-only path for already running games.
  for (const { metrics } of [start, idleStart]) {
    if (metrics.audioUnlocked === false || metrics.audioContextState === "locked" ||
        metrics.audioContextState === "suspended" || metrics.audioMuted === true) return;
  }
  const baseline = read(start), idleBaseline = read(idleStart);
  if (!hostAudible && (!baseline || !idleBaseline)) return;
  let matchedTicks = 0, cueExcess = 0, peakExcess = 0, actionObserved = false, terminalActionObserved = false;
  let hostMatchedTicks = 0, hostActionObserved = false, hostTerminalActionObserved = false;
  let explicitlyMuted = input.preResetEnd?.metrics.audioMuted === true;
  for (const point of input.active.points) {
    const isTerminalTransition = point.snapshot.phase === "cleared" || point.snapshot.phase === "failed";
    if (point.tick < start.tick || (point.tick === start.tick && !isTerminalTransition)) continue;
    if (point.snapshot.metrics.audioMuted === true) explicitlyMuted = true;
    const control = idle.get(point.tick);
    if (!control || control.phase !== "playing" || typeof control.metrics[name] !== typeof equals ||
        control.metrics[name] === equals) continue;
    hostMatchedTicks++;
    if (point.snapshot.metrics[name] === equals) {
      hostActionObserved = true;
      if (isTerminalTransition) hostTerminalActionObserved = true;
    }
    if (baseline && idleBaseline) {
      const a = read(point.snapshot), b = read(control);
      if (!a || !b || a.cues < baseline.cues || b.cues < idleBaseline.cues) continue;
      matchedTicks++;
      const cues = (a.cues - baseline.cues) - (b.cues - idleBaseline.cues);
      if (point.snapshot.metrics[name] === equals) {
        actionObserved = true;
        if (isTerminalTransition) terminalActionObserved = true;
        cueExcess = Math.max(cueExcess, cues);
      }
      if (cues > 0) {
        const idleRise = Math.max(0, b.peak - idleBaseline.peak);
        peakExcess = Math.max(peakExcess, (a.peak - baseline.peak) - idleRise);
      }
    }
  }
  const minHostMatchedTicks = hostTerminalActionObserved ? 1 : 2;
  const requestedBaselines = "idleHostAudio" in input || "preInputHostAudio" in input;
  const completeBaselines = !requestedBaselines || (input.idleHostAudio && input.preInputHostAudio);
  if (hostAudible && host && completeBaselines && !explicitlyMuted && hostActionObserved && hostMatchedTicks >= minHostMatchedTicks) {
    const baselinePeak = Math.max(input.idleHostAudio?.peak ?? 0, input.preInputHostAudio?.peak ?? 0);
    const baselineTriggers = Math.max(input.idleHostAudio?.activeTriggers ?? 0, input.preInputHostAudio?.activeTriggers ?? 0);
    const hostPeakDelta = Math.max(0, host.peak - baselinePeak);
    const hostCues = Math.max(0, host.activeTriggers - baselineTriggers);
    if (hostPeakDelta >= HOST_AUDIO_SILENCE_PEAK && hostCues > 0) {
      return {
        audioCueCount: hostCues,
        audioPeakDelta: Number(hostPeakDelta.toFixed(6)),
        matchedTicks: hostMatchedTicks,
        hostAudioVerified: true,
        hostAudioPeak: host.peak,
        hostAudioMaxRms: host.maxRms,
        hostAudioActiveTriggers: host.activeTriggers,
        provenance: "representative_action",
      };
    }
  }
  const minMatchedTicks = terminalActionObserved ? 1 : 2;
  if (!actionObserved || matchedTicks < minMatchedTicks || cueExcess <= 0 || peakExcess <= 0) return;
  const verdict = assessHostAudio({ audioCueCount: cueExcess, audioPeakDelta: peakExcess }, host);
  if (explicitlyMuted && verdict.hostAudioVerified !== false) return;
  return {
    audioCueCount: cueExcess,
    audioPeakDelta: peakExcess,
    matchedTicks,
    provenance: "representative_action",
    ...(verdict.hostAudioVerified !== undefined ? { hostAudioVerified: verdict.hostAudioVerified } : {}),
    ...(verdict.discrepancy ? { hostAudioDiscrepancy: verdict.discrepancy } : {}),
    ...(hostMeasured && host ? {
      hostAudioPeak: host.peak,
      hostAudioMaxRms: host.maxRms,
      hostAudioActiveTriggers: host.activeTriggers,
    } : {}),
  };
}

/** Real output measured by the host's own AnalyserNode taps (never by game-reported metrics). */
export interface HostAudioObservation {
  /** AudioContexts the page created (or first connected to its destination). */
  contextsCreated: number;
  contextStates: string[];
  /** Node→destination connections tapped by the host analyser. */
  destinationConnections: number;
  /** Analyser reads taken while a context was running. */
  runningSamples: number;
  /** Seconds of audio-graph render time observed across running samples. */
  renderedSeconds: number;
  /** Max absolute waveform amplitude seen by the host analyser (0..1+). */
  peak: number;
  meanRms: number;
  maxRms: number;
  /** Silent→audible (peak >= 0.01) transitions, i.e. distinct audible cues heard by the host. */
  activeTriggers: number;
}

export const HOST_AUDIO_SILENCE_PEAK = 0.0005;
const HOST_AUDIO_MIN_RUNNING_SAMPLES = 4;
const HOST_AUDIO_MIN_RENDERED_SECONDS = 0.1;

/**
 * Installed with `addInitScript` before any game script runs. Transparently wraps the
 * AudioContext constructors and `AudioNode.prototype.connect`; every connection to a
 * context's destination is also fanned into a host-owned AnalyserNode (an automatic-pull
 * node, so the game's audible graph and timing stay untouched). Measures true RMS/peak
 * and audible trigger count, exposed read-only at `window.__PRESSMAKE_HOST_AUDIO_PROBE__`.
 */
export function hostAudioProbeScript(mode?: import("@pressmake/protocol").ExperienceReviewRequest["audio"]) {
  return String.raw`(() => {
  try {
    const w = window;
    ${mode ? reviewClockScript(mode) : ""}
    if (w.__PRESSMAKE_HOST_AUDIO_PROBE__) return;
    const NodeCtor = w.AudioNode;
    const AnalyserCtor = w.AnalyserNode;
    const BaseCtor = w.BaseAudioContext || w.AudioContext || w.webkitAudioContext;
    if (!NodeCtor || !AnalyserCtor || !BaseCtor || typeof NodeCtor.prototype.connect !== "function") return;
    const origConnect = NodeCtor.prototype.connect;
    const origDisconnect = NodeCtor.prototype.disconnect;
    const origCreateAnalyser = BaseCtor.prototype.createAnalyser;
    const origRead = AnalyserCtor.prototype.getFloatTimeDomainData;
    const setIntervalRef = w.setInterval.bind(w);
    const records = [];
    let closedRenderedSeconds = 0;
    const tracked = new WeakMap();
    const stats = { contextsCreated: 0, destinationConnections: 0, runningSamples: 0, peak: 0, sumRms: 0, maxRms: 0, activeTriggers: 0 };
    const track = (ctx) => {
      if (!ctx || typeof ctx !== "object") return null;
      if (typeof w.OfflineAudioContext === "function" && ctx instanceof w.OfflineAudioContext) return null;
      const known = tracked.get(ctx);
      if (known) return known;
      if (records.length >= 16) return null;
      try {
        const analyser = origCreateAnalyser.call(ctx);
        analyser.fftSize = 2048;
        let peakAnalyser = null;
        let peakBuf = null;
        try {
          const wide = origCreateAnalyser.call(ctx);
          wide.fftSize = 32768;
          peakAnalyser = wide;
          peakBuf = new Float32Array(wide.fftSize);
        } catch {}
        const rec = { ctx, analyser, buf: new Float32Array(analyser.fftSize), peakAnalyser, peakBuf, firstTime: null, lastTime: null, audible: false };
        tracked.set(ctx, rec);
        records.push(rec);
        stats.contextsCreated++;
        return rec;
      } catch { return null; }
    };
    const wrapCtor = (Ctor) => new Proxy(Ctor, {
      construct(target, args, newTarget) {
        const ctx = Reflect.construct(target, args, newTarget);
        track(ctx);
        return ctx;
      },
    });
    const OrigAC = w.AudioContext;
    const OrigWebkitAC = w.webkitAudioContext;
    if (typeof OrigAC === "function") w.AudioContext = wrapCtor(OrigAC);
    if (typeof OrigWebkitAC === "function") {
      w.webkitAudioContext = OrigWebkitAC === OrigAC ? w.AudioContext : wrapCtor(OrigWebkitAC);
    }
    NodeCtor.prototype.connect = function (destination, output) {
      const result = origConnect.apply(this, arguments);
      try {
        const ctx = this && this.context;
        if (destination && ctx && destination === ctx.destination) {
          const rec = track(ctx);
          if (rec && this !== rec.analyser && this !== rec.peakAnalyser) {
            const outIdx = typeof output === "number" ? output : 0;
            origConnect.call(this, rec.analyser, outIdx);
            rec.connected = true;
            if (rec.peakAnalyser) {
              try { origConnect.call(this, rec.peakAnalyser, outIdx); } catch {}
            }
            stats.destinationConnections++;
          }
        }
      } catch {}
      return result;
    };
    NodeCtor.prototype.disconnect = function (destination, output) {
      const result = origDisconnect.apply(this, arguments);
      try {
        const ctx = this.context;
        const rec = tracked.get(ctx);
        if (rec && destination === ctx.destination) {
          if (typeof output === "number") {
            origDisconnect.call(this, rec.analyser, output);
            if (rec.peakAnalyser) { try { origDisconnect.call(this, rec.peakAnalyser, output); } catch {} }
          } else {
            origDisconnect.call(this, rec.analyser);
            if (rec.peakAnalyser) { try { origDisconnect.call(this, rec.peakAnalyser); } catch {} }
          }
        }
      } catch {}
      return result;
    };
    const duration = (rec) => rec.firstTime !== null && rec.lastTime !== null
      ? Math.max(0, rec.lastTime - rec.firstTime) : 0;
    const sample = () => {
      for (let index = records.length - 1; index >= 0; index--) {
        const rec = records[index];
        try {
          if (rec.ctx.state === "closed") {
            closedRenderedSeconds += duration(rec);
            records.splice(index, 1);
            continue;
          }
          if (rec.ctx.state !== "running") continue;
          const t = rec.ctx.currentTime;
          if (rec.firstTime === null) rec.firstTime = t;
          rec.lastTime = t;
          origRead.call(rec.analyser, rec.buf);
          let windowPeak = 0;
          let sq = 0;
          for (let i = 0; i < rec.buf.length; i++) {
            const v = rec.buf[i];
            const a = v < 0 ? -v : v;
            if (a > windowPeak) windowPeak = a;
            sq += v * v;
          }
          let peak = windowPeak;
          if (rec.peakAnalyser && rec.peakBuf) {
            try {
              origRead.call(rec.peakAnalyser, rec.peakBuf);
              for (let i = 0; i < rec.peakBuf.length; i++) {
                const v = rec.peakBuf[i];
                const a = v < 0 ? -v : v;
                if (a > peak) peak = a;
              }
            } catch {}
          }
          if (!Number.isFinite(peak) || !Number.isFinite(sq)) continue;
          ${mode ? "clock.read(rec);" : ""}
          const rms = Math.sqrt(sq / rec.buf.length);
          stats.runningSamples++;
          if (peak > stats.peak) stats.peak = peak;
          stats.sumRms += rms;
          if (rms > stats.maxRms) stats.maxRms = rms;
          const audible = windowPeak >= 0.005;
          if ((audible && !rec.audible) || (peak >= 0.005 && stats.activeTriggers === 0)) stats.activeTriggers++;
          rec.audible = audible;
        } catch {}
      }
    };
    setIntervalRef(sample, 25);
    const read = () => {
      sample();
      let renderedSeconds = closedRenderedSeconds;
      for (const rec of records) renderedSeconds += duration(rec);
      return {
        contextsCreated: stats.contextsCreated,
        contextStates: records.map((rec) => { try { return String(rec.ctx.state); } catch { return "unknown"; } }),
        destinationConnections: stats.destinationConnections,
        runningSamples: stats.runningSamples,
        renderedSeconds: Number(renderedSeconds.toFixed(4)),
        peak: Number(stats.peak.toFixed(6)),
        meanRms: stats.runningSamples ? Number((stats.sumRms / stats.runningSamples).toFixed(6)) : 0,
        maxRms: Number(stats.maxRms.toFixed(6)),
        activeTriggers: stats.activeTriggers,
      };
    };
    Object.defineProperty(w, "__PRESSMAKE_HOST_AUDIO_PROBE__", {
      value: Object.freeze({ read }), writable: false, configurable: false, enumerable: false,
    });
  } catch {}
})()`;
}

export const IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN = hostAudioProbeScript();

/** Reads the host probe; absent probes (Electron, older runners) return `undefined`. */
export const IN_PAGE_READ_HOST_AUDIO_PROBE_FN = "(() => { try { return window.__PRESSMAKE_HOST_AUDIO_PROBE__?.read?.() ?? null; } catch { return null; } })()";

export function parseHostAudioObservation(raw: unknown): HostAudioObservation | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, max = Number.MAX_SAFE_INTEGER) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : undefined;
  const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  const contextsCreated = count(r.contextsCreated), runningSamples = count(r.runningSamples), peak = num(r.peak, 16);
  const destinationConnections = count(r.destinationConnections), activeTriggers = count(r.activeTriggers);
  const renderedSeconds = num(r.renderedSeconds), meanRms = num(r.meanRms, 16), maxRms = num(r.maxRms, 16);
  // Missing fields must not become a pristine, never-running baseline for an unlock.
  if (contextsCreated === undefined || runningSamples === undefined || peak === undefined ||
      destinationConnections === undefined || activeTriggers === undefined || renderedSeconds === undefined ||
      meanRms === undefined || maxRms === undefined || !Array.isArray(r.contextStates)) return undefined;
  return {
    contextsCreated,
    contextStates: r.contextStates.filter((s): s is string => typeof s === "string").slice(0, 16),
    destinationConnections, runningSamples, renderedSeconds, peak, meanRms, maxRms, activeTriggers,
  };
}

export interface HostAudioVerdict {
  /** true = host heard real waveform; false = host proved a rendered graph stayed silent; undefined = not measurable. */
  hostAudioVerified?: boolean;
  /** Present only when the game claims audible feedback the host proved silent. */
  discrepancy?: string;
}

/**
 * Anti-self-attestation: game-reported audio metrics are only trusted when the host's own
 * analyser saw a waveform. Pages without an AudioContext (silent unit fixtures) or whose
 * graph never rendered stay unjudged instead of failing.
 */
export function assessHostAudio(
  claim: { audioCueCount?: number | undefined; audioPeakDelta?: number | undefined },
  host: HostAudioObservation | undefined,
): HostAudioVerdict {
  if (!host || host.contextsCreated === 0) return {};
  if (host.runningSamples < HOST_AUDIO_MIN_RUNNING_SAMPLES || host.renderedSeconds < HOST_AUDIO_MIN_RENDERED_SECONDS) return {};
  if (host.peak >= HOST_AUDIO_SILENCE_PEAK) return { hostAudioVerified: true };
  const cues = claim.audioCueCount ?? 0, peakDelta = claim.audioPeakDelta ?? 0;
  if (cues > 0 && peakDelta > 0.05) {
    return {
      hostAudioVerified: false,
      discrepancy: `game reported ${cues} cue(s) with peak change ${Number(peakDelta.toFixed(4))}, ` +
        `but the host AnalyserNode measured a silent output (peak=${host.peak} < ${HOST_AUDIO_SILENCE_PEAK} over ` +
        `${host.runningSamples} running samples, ${host.contextsCreated} AudioContext(s))`,
    };
  }
  return { hostAudioVerified: false };
}
