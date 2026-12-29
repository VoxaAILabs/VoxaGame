import {
  auditProjectFixedStepInterpolation,
  inspectFixedStepInterpolationSource,
  type FixedStepInterpolationDiagnostic,
} from "@pressmake/protocol";

export {
  auditProjectFixedStepInterpolation as auditFixedStepPresentation,
  inspectFixedStepInterpolationSource,
  type FixedStepInterpolationDiagnostic,
};

export interface FixedStepMotionSample {
  readonly actorX: number;
  readonly actorZ?: number;
  readonly cameraX: number;
  readonly cameraZ?: number;
}

export interface FixedStepMotionJitterSummary {
  readonly frames: number;
  readonly zeroAdvanceFrames: number;
  readonly minActorStepMeters: number;
  readonly maxActorStepMeters: number;
  readonly actorStepSawtoothMeters: number;
  readonly maxCameraGapDeltaMeters: number;
  readonly cameraGapPeakToPeakMeters: number;
  readonly jittery: boolean;
}

/**
 * Evaluates frame-to-frame actor displacement and camera-to-actor gap stability across
 * rendered frames (e.g. 120 Hz / 8.33ms or non-aligned 11ms intervals stepping a 60 Hz sim).
 */
export function summarizeFixedStepMotionJitter(
  samples: readonly FixedStepMotionSample[],
  options?: { readonly movingThresholdMeters?: number; readonly jitterThresholdMeters?: number },
): FixedStepMotionJitterSummary | undefined {
  if (samples.length < 4) return undefined;
  const movingThreshold = options?.movingThresholdMeters ?? 1e-4;
  const jitterThreshold = options?.jitterThresholdMeters ?? 0.05;
  const actorSteps: number[] = [];
  const camGaps: number[] = [];
  const camGapDeltas: number[] = [];

  for (let i = 0; i < samples.length; i++) {
    const cur = samples[i]!;
    const gap = Math.hypot(cur.actorX - cur.cameraX, (cur.actorZ ?? 0) - (cur.cameraZ ?? 0));
    camGaps.push(gap);
    if (i === 0) continue;
    const prev = samples[i - 1]!;
    const step = Math.hypot(cur.actorX - prev.actorX, (cur.actorZ ?? 0) - (prev.actorZ ?? 0));
    actorSteps.push(step);
    camGapDeltas.push(Math.abs(gap - camGaps[i - 1]!));
  }

  const maxActorStepMeters = Math.max(...actorSteps);
  const minActorStepMeters = Math.min(...actorSteps);
  const actorStepSawtoothMeters = maxActorStepMeters - minActorStepMeters;
  const zeroAdvanceFrames =
    maxActorStepMeters > movingThreshold ? actorSteps.filter((step) => step <= movingThreshold).length : 0;
  const maxCameraGapDeltaMeters = Math.max(...camGapDeltas);
  const cameraGapPeakToPeakMeters = Math.max(...camGaps) - Math.min(...camGaps);

  return {
    frames: samples.length,
    zeroAdvanceFrames,
    minActorStepMeters: Number(minActorStepMeters.toFixed(6)),
    maxActorStepMeters: Number(maxActorStepMeters.toFixed(6)),
    actorStepSawtoothMeters: Number(actorStepSawtoothMeters.toFixed(6)),
    maxCameraGapDeltaMeters: Number(maxCameraGapDeltaMeters.toFixed(6)),
    cameraGapPeakToPeakMeters: Number(cameraGapPeakToPeakMeters.toFixed(6)),
    jittery: zeroAdvanceFrames > 0 || maxCameraGapDeltaMeters > jitterThreshold,
  };
}

/** Optional host-side diagnostic, not a GPU FPS or input latency measurement. */
export function summarizeFrameCadence(stamps: readonly number[]) {
  if (stamps.length > 2400 || stamps.some(stamp => !Number.isFinite(stamp))) return undefined;
  const gaps = stamps.slice(1).map((time, i) => time - stamps[i]!);
  return summarizeIntervals(gaps);
}

// Separate windows (before and after a screenshot) contain only measured gaps.
function summarizeIntervals(gaps: readonly number[]) {
  if (gaps.length < 10 || gaps.length >= 2400 || gaps.some(gap => !Number.isFinite(gap) || gap <= 0)) return undefined;
  const sorted = [...gaps].sort((a, b) => a - b);
  const nth = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1]!;
  const ms = (value: number) => Math.max(0.01, Math.round(value * 100) / 100);
  return {
    mode: "idle-playing-raf" as const,
    intervals: gaps.length,
    measuredMs: ms(gaps.reduce((total, gap) => total + gap, 0)),
    medianFrameIntervalMs: ms(nth(0.5)),
    p95FrameIntervalMs: ms(nth(0.95)),
    p99FrameIntervalMs: ms(nth(0.99)),
    worstFrameIntervalMs: ms(sorted.at(-1)!),
    over33ms: gaps.filter(gap => gap > 1000 / 30).length,
    over50ms: gaps.filter(gap => gap > 50).length,
  };
}

export function summarizeActionIntervals(gaps?: readonly number[]) {
  const cadence = Array.isArray(gaps) ? summarizeIntervals(gaps) : undefined;
  return cadence ? { ...cadence, mode: "representative-action-raf" as const } : undefined;
}

export function summarizeRepresentativeCadence(stamps: readonly number[] | null | undefined) {
  const cadence = Array.isArray(stamps) ? summarizeFrameCadence(stamps) : undefined;
  return cadence ? { ...cadence, mode: "representative-action-raf" as const } : undefined;
}

/** Diagnostic only. A missing paired tick or clock sample is never zero latency. */
export interface BehaviorSummary {
  artifactDigestHex: string;
  inputDigest: string;
  seed: number;
  sceneId: string;
  viewport: { id: string; width: number; height: number };
  deliveryTick: number;
  matchedTicks: number;
  firstFeedbackTicks: number | null;
  firstFeedbackMs: number | null;
  stateChangeCount: number;
  idleChangeCount: number;
  differentFromIdleCount: number;
  frameIntervals: number;
  rafP50Ms: number | null;
  rafP95Ms: number | null;
  rafP99Ms: number | null;
}

/** Candidate minus baseline. The observations are never used to issue a pass. */
export function compareBehavior(baseline: BehaviorSummary, candidate: BehaviorSummary) {
  if (baseline.seed !== candidate.seed || baseline.sceneId !== candidate.sceneId ||
      baseline.inputDigest !== candidate.inputDigest || baseline.viewport.id !== candidate.viewport.id ||
      baseline.viewport.width !== candidate.viewport.width || baseline.viewport.height !== candidate.viewport.height ||
      !baseline.matchedTicks || !candidate.matchedTicks) return undefined;
  const delta = (a: number | null, b: number | null) => a === null || b === null ? null : Number((b - a).toFixed(2));
  return {
    baselineArtifact: baseline.artifactDigestHex, candidateArtifact: candidate.artifactDigestHex,
    seed: candidate.seed, viewport: candidate.viewport, sceneId: candidate.sceneId, inputDigest: candidate.inputDigest,
    firstFeedbackTicks: delta(baseline.firstFeedbackTicks, candidate.firstFeedbackTicks),
    firstFeedbackMs: delta(baseline.firstFeedbackMs, candidate.firstFeedbackMs),
    stateChangeCount: candidate.stateChangeCount - baseline.stateChangeCount,
    idleChangeCount: candidate.idleChangeCount - baseline.idleChangeCount,
    differentFromIdleCount: candidate.differentFromIdleCount - baseline.differentFromIdleCount,
    rafP50Ms: delta(baseline.rafP50Ms, candidate.rafP50Ms),
    rafP95Ms: delta(baseline.rafP95Ms, candidate.rafP95Ms),
    rafP99Ms: delta(baseline.rafP99Ms, candidate.rafP99Ms),
  };
}

// Installed only for an opt-in native replay, after the Start input has finished.
// This intentionally measures browser scheduling, not GPU presentation or input latency.
export function armRepresentativeCadence(): void {
  const host = window as typeof window & {
    __PRESSMAKE__?: { getSnapshot?: () => { phase?: string; tick?: number; sceneId?: string; seed?: number } };
    __pmTakeRepresentativeCadence?: () => number[] | null;
  };
  const types = ["keydown", "pointerdown", "touchstart"] as const;
  const stamps: number[] = [];
  let first: ReturnType<NonNullable<NonNullable<typeof host.__PRESSMAKE__>["getSnapshot"]>>;
  let frame = 0;
  let expired = false;
  let hidden = false;
  const read = () => host.__PRESSMAKE__?.getSnapshot?.();
  const removeInputs = () => {
    for (const type of types) window.removeEventListener(type, begin, true);
  };
  const onVisibility = () => {
    if (document.visibilityState !== "visible") hidden = true;
  };
  const cleanup = () => {
    removeInputs();
    document.removeEventListener("visibilitychange", onVisibility);
    cancelAnimationFrame(frame);
    clearTimeout(deadline);
    delete host.__pmTakeRepresentativeCadence;
  };
  function begin(event: Event) {
    if (!event.isTrusted || hidden || document.visibilityState !== "visible") return;
    const snap = read();
    if (snap?.phase !== "playing" || !Number.isSafeInteger(snap.tick)) return;
    first = { ...snap };
    removeInputs();
    frame = requestAnimationFrame(sample);
  }
  function sample(stamp: number) {
    if (hidden || document.visibilityState !== "visible") { hidden = true; return; }
    if (stamps.length >= 2400) { expired = true; cleanup(); return; }
    stamps.push(stamp);
    frame = requestAnimationFrame(sample);
  }
  const deadline = setTimeout(() => { expired = true; cleanup(); }, 15_000);
  for (const type of types) window.addEventListener(type, begin, true);
  document.addEventListener("visibilitychange", onVisibility);
  host.__pmTakeRepresentativeCadence = () => {
    cleanup();
    const last = read();
    if (!first || hidden || expired || document.visibilityState !== "visible" || !last ||
        last.sceneId !== first.sceneId || last.seed !== first.seed || !Number.isSafeInteger(last.tick) ||
        last.tick! <= first.tick!) return null;
    return stamps;
  };
}

// Passed as a Playwright function; keep this browser routine self-contained.
export function measurePlayingAnimationFrames(durationMs: number): Promise<number[] | null> {
  return new Promise(resolve => {
    const times: number[] = [];
    const snapshot = () => (window as typeof window & {
      __PRESSMAKE__?: { getSnapshot?: () => { phase?: string; tick?: number } };
    }).__PRESSMAKE__?.getSnapshot?.();
    if (document.visibilityState !== "visible" || snapshot()?.phase !== "playing") {
      resolve(null);
      return;
    }
    const initialTick = snapshot()?.tick;
    if (typeof initialTick !== "number" || !Number.isFinite(initialTick)) {
      resolve(null);
      return;
    }
    let frame = 0;
    const deadline = setTimeout(() => {
      cancelAnimationFrame(frame);
      resolve(null);
    }, durationMs + 1500);
    const sample = (timestamp: number) => {
      if (document.visibilityState !== "visible") {
        clearTimeout(deadline);
        resolve(null);
        return;
      }
      times.push(timestamp);
      if (timestamp - times[0]! >= durationMs) {
        clearTimeout(deadline);
        const final = snapshot();
        resolve(final?.phase === "playing" && (final.tick ?? -1) > initialTick ? times : null);
      } else {
        frame = requestAnimationFrame(sample);
      }
    };
    frame = requestAnimationFrame(sample);
  });
}

/** Consecutive main-surface submissions in the first two seconds after delivery.
 * Require a sample across the far edge so a truncated run cannot look smooth.
 * Include the interval crossing that edge to retain a late stall. */
export function summarizePostInputDraws(stamps: readonly number[], deliveredMs: number) {
  if (!Number.isFinite(deliveredMs) || deliveredMs < 0 || stamps.length > 2400 ||
      stamps.some((t, i) => !Number.isFinite(t) || t < 0 || (i > 0 && t <= stamps[i - 1]!))) return null;
  const first = stamps.findIndex(t => t >= deliveredMs);
  const end = stamps.findIndex(t => t >= deliveredMs + 2000);
  if (first < 0 || end <= first) return null;
  const summary = summarizeFrameCadence(stamps.slice(first, end + 1));
  return summary ? {
    windowMs: 2000, intervals: summary.intervals,
    firstDrawAfterInputMs: Number((stamps[first]! - deliveredMs).toFixed(2)),
    p95Ms: summary.p95FrameIntervalMs, maxIntervalMs: summary.worstFrameIntervalMs,
  } : null;
}
