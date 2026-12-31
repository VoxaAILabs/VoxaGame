import path from "node:path";
import { readWithin } from "./replay-condition.js";
import { sha256Hex } from "@pressmake/protocol/node";
import { summarizeActionIntervals, type BehaviorSummary } from "./frame-cadence.js";
export { compareBehavior, type BehaviorSummary } from "./frame-cadence.js";
export { decodeStandardPngRgba } from "./png.js";
export { IN_PAGE_RUN_SCENE_AUDIT_FN, createEmptySceneAuditReport, parseSceneAuditViewportReport } from "./scene-audit.js";
import { assessUiCraftEvidence, assessViewportQuality, assessVisualCraft, isSilentAudioDeclared, pendingVisualReviewReason, type ViewportQuality } from "./quality-gate.js";
import {
  mergeHostAudioObservations,
  type GestureAudioUnlockProof,
  type HostAudioObservation,
} from "./representative-audio.js";
import { rankAndCapUiLayoutFixHints } from "./ui-layout-audit.js";
import {
  GameSnapshotSchema,
  PlaytestEvidenceSchema,
  canonicalJson,
  evaluatePromotionGate,
  sceneAuditCameraContextForProfile,
  summarizeSceneAudits,
  type AssertionResult,
  type GameSnapshot,
  type GpuCapabilityProbe,
  type InputTraceStep,
  type PlayabilityStatus,
  type PlaytestEvidence,
  type PlaytestProfile,
  type RuntimeEnvironmentInfo,
  type TerminalOutcomeRunEvidence,
  type VisualAssessment,
  type VisualGateMode,
  type VisualReviewEvidenceManifest,
  type VisualReviewStatus,
  type WheelRotationEvidence,
} from "@pressmake/protocol";

import {
  REQUIRED_GAMEPLAY_NUMERIC_METRICS,
  buildGpuCapabilityProbe,
  classifyGpuAdapterCapabilities,
  classifyRenderMode,
  getFiniteMetric,
  missingRequiredMetrics,
  parseDrainedTrajectory as parseTrajectory,
  withGameplayCanvasEnvironment,
  type DrainedTrajectory,
  type GameplayCanvasProbe,
  type GameplayVerificationMode,
  type GpuAdapterClassification,
  type InputDeliveryBoundary,
  type QualityInputCommand,
  type RuntimeProbeResult,
  type TrajectoryPoint,
} from "./assertion-primitives.js";
export {
  REQUIRED_GAMEPLAY_NUMERIC_METRICS,
  buildGpuCapabilityProbe,
  classifyGpuAdapterCapabilities,
  classifyRenderMode,
  getFiniteMetric,
  missingRequiredMetrics,
  withGameplayCanvasEnvironment,
  type DrainedTrajectory,
  type GameplayCanvasProbe,
  type GameplayVerificationMode,
  type GpuAdapterClassification,
  type InputDeliveryBoundary,
  type QualityInputCommand,
  type RuntimeProbeResult,
  type TrajectoryPoint,
};

// Native and automation backends both drain through this boundary. Attach
// the delivery observation to the last point, outside the game snapshot.
export function parseDrainedTrajectory(...args: Parameters<typeof parseTrajectory>): DrainedTrajectory {
  const result = parseTrajectory(...args);
  const raw = args[0].at(-1);
  const last = result.points.at(-1);
  if (last && !result.violations.length && raw && typeof raw === "object" && "__pmDelivery" in raw) {
    Object.assign(last, { delivery: raw.__pmDelivery });
  }
  return result;
}

// Real input can arrive several frames after the start snapshot when the browser is busy,
// and racing/action games with launch countdowns or slow starts can take up to ~3s (180 ticks at 60Hz).
export const ACTION_CONTROL_END_TICK = 180;

// Keep the independent idle run alive beyond native mobile drags, CDP scheduling, and slower sandbox startups.
export const SANDBOX_CONTROL_END_TICK = 120;

export interface CanvasTouchDrag {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export function canvasTouchDragTrace(tick: number, drag: CanvasTouchDrag, width: number, height: number): InputTraceStep {
  const fraction = (value: number, size: number) => Math.max(0, Math.min(1, value / size));
  return {
    tick,
    action: "pointer_drag",
    xRatio: fraction(drag.startX, width),
    yRatio: fraction(drag.startY, height),
    toXRatio: fraction(drag.endX, width),
    toYRatio: fraction(drag.endY, height),
  };
}


// Older ledgers recorded false even though the Three.js blank entry mounts a renderer.
export function effectiveWebGLRequirement(
  project: { engineId: string; skeletonId?: string },
  declared: boolean,
): boolean {
  return declared || (project.engineId === "three-3d" && project.skeletonId === "blank");
}

export function actionRecordingEndTick(startTick: number, deliveryTick?: number, responseTicks = 18): number {
  return Math.max(28, Math.max(startTick, deliveryTick ?? 0) + responseTicks);
}

export function postRestartRecordingEndTick(
  afterRestartTick: number,
  maxControlTick?: number,
  minTicksAfterClear = 12,
): number {
  const safeAfter = Number.isFinite(afterRestartTick) ? Math.max(0, Math.floor(afterRestartTick)) : 0;
  const desired = Math.max(22, safeAfter + minTicksAfterClear);
  if (typeof maxControlTick === "number" && Number.isFinite(maxControlTick)) {
    const safeMax = Math.floor(maxControlTick);
    if (safeMax >= 22) return Math.min(desired, safeMax);
  }
  return desired;
}

export interface RestartBoundary {
  before: unknown;
  after?: unknown;
}

export interface RestartTrajectory extends DrainedTrajectory {
  // Earlier action samples expose transient leaks, but cannot by themselves
  // prove the restarted game is still advancing at the live checkpoint.
  liveTick?: number;
}

// Keep the later live checkpoint for the recording horizon. A missing input
// or rollback observation leaves the original strict checkpoint in force.
export function restartCheckpoints(
  before: GameSnapshot | null,
  live: GameSnapshot,
  boundary: RestartBoundary | null,
  mode: GameplayVerificationMode,
) {
  if (!boundary?.after) return { before, after: live };
  const delivered = GameSnapshotSchema.parse(boundary.before);
  const reset = GameSnapshotSchema.parse(boundary.after);
  if (!before || delivered.tick < before.tick || reset.tick >= delivered.tick) return { before, after: live };
  if (delivered.seed !== before.seed || delivered.sceneId !== before.sceneId ||
      live.seed !== reset.seed || live.sceneId !== reset.sceneId ||
      (live.phase !== "playing" && live.phase !== "menu") ||
      live.tick < reset.tick || missingRequiredMetrics(live, mode).length) {
    throw new Error("Inconsistent restart telemetry at input delivery, reset or live checkpoint");
  }
  // A menu has no gameplay to earn new points. Check it before Start can
  // clear a delayed write, without hiding a dirty initial reset.
  if (mode === "action" && live.phase === "menu" && live.metrics.score !== reset.metrics.score) {
    throw new Error("Score changed before re-entering play after restart");
  }
  if (live.phase === "menu") return { before: delivered, after: live };
  return { before: delivered, after: reset };
}

function appendedEvents(before: readonly string[], after: readonly string[]): readonly string[] {
  // The telemetry event list retains a rolling tail. Match its surviving prefix before
  // attributing newly appended events, including a second occurrence of the same event.
  for (let overlap = Math.min(before.length, after.length); overlap > 0; overlap--) {
    if (after.slice(0, overlap).every((event, i) => event === before[before.length - overlap + i])) {
      return after.slice(overlap);
    }
  }
  return after;
}

const CLOCK_METRIC_RE =
  /^(?:tick|fps|frames?|framecount|timestamp|(?:(?:elapsed|delta|wall|wallclock|game|sim|simulation|play|total|round|match|level|stage|wave|turn|run|session|remaining|countdown)?time(?:left|remaining)?|(?:round|match|level|stage|wave|turn|game|sim|play|countdown)?timer|(?:round|match|level|stage|wave|turn|game)?countdown|elapsed|clock|deltatime)(?:ms|s|sec|seconds)?)$/i;

/** Returns true for rendering/round/countdown clock telemetry keys that may legitimately differ across runs. */
export function isClockMetricKey(key: string): boolean {
  return CLOCK_METRIC_RE.test(key.replace(/[-_ ]/g, ""));
}

// Frame timing and renderer work can vary between paints of the same tick.
// They also cannot be used as evidence of a gameplay response.
const RENDER_COUNTER_KEYS = new Set(["drawCalls", "triangles"]);
const FRAME_TIMING_KEYS = new Set([
  "frameMs", "frameTimeMs", "frameIntervalMs", "renderMs", "renderTimeMs",
  "cpuFrameMs", "gpuFrameMs", "hostFrameMs", "gpuTimeMs", "cpuTimeMs",
  "frameTimeP50Ms", "frameTimeP95Ms", "frameTimeP99Ms",
]);

export function isFrameTimingKey(key: string): boolean {
  return FRAME_TIMING_KEYS.has(key) || RENDER_COUNTER_KEYS.has(key);
}

const AUDIO_AMPLITUDE_METRIC_KEYS = new Set([
  "audioOutputPeak",
  "audioPeakDelta",
  "audioRms",
  "audioWindLevel",
]);

/**
 * Returns true for real-time hardware audio amplitude telemetry keys (e.g. AnalyserNode
 * peaks/RMS from looping BGM) that depend on wall-clock audio decode/playback phase and
 * may legitimately jitter across deterministic simulation runs.
 * Deterministic audio state keys (`audioMuted`, `audioUnlocked`, `audioContextState`,
 * `audioCueCount`) remain strictly diffed, while live peaks are verified by `audio_responsiveness`.
 */
export function isNonDeterministicAudioAmplitudeKey(key: string): boolean {
  return AUDIO_AMPLITUDE_METRIC_KEYS.has(key);
}

function formatDiffValue(value: number | string | boolean | undefined, decimals?: number): string {
  if (typeof value === "number") {
    return Number.isFinite(value) && decimals !== undefined ? value.toFixed(decimals) : String(value);
  }
  if (value === undefined) return "undefined";
  return JSON.stringify(value);
}

function valuesDiffer(a: unknown, b: unknown, tolerance: number): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return !Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > tolerance;
  }
  return a !== b;
}

function formatObjectRef(obj: GameSnapshot["objects"][number]): string {
  return obj.sceneId ? `${obj.sceneId}/${obj.objectId}` : obj.objectId;
}

function formatSnapshotDiffSummary(diffs: readonly string[], maxItems = 6): string {
  if (diffs.length === 0) return "no field-level diff captured";
  const shown = diffs.slice(0, maxItems).join("; ");
  return diffs.length > maxItems ? `${shown} (+${diffs.length - maxItems} more)` : shown;
}

// At the same simulation tick two paints can have different interpolation phases.
// Apply the same presentation tolerance before and after a gesture. A change
// small enough for an idle replay cannot by itself prove that input worked.
const PROJECTION_TOLERANCE = 0.005;
const REPLAY_PROJECTION_TOLERANCE = 0.01;

function describeObjectsDiff(
  a: GameSnapshot,
  b: GameSnapshot,
  labelA = "ctrl",
  labelB = "input",
  projectionTolerance = PROJECTION_TOLERANCE,
): string[] {
  const diffs: string[] = [];
  const aObjs = a.objects;
  const bObjs = b.objects;
  if (aObjs.length !== bObjs.length) {
    diffs.push(`objects.length (${labelA}=${aObjs.length}, ${labelB}=${bObjs.length})`);
  }
  const objectKey = (obj: GameSnapshot["objects"][number]) => JSON.stringify([obj.sceneId, obj.objectId]);
  const byId = new Map<string, GameSnapshot["objects"][number]>();
  const duplicateKeys: string[] = [];
  for (const obj of bObjs) {
    const key = objectKey(obj);
    if (byId.has(key)) duplicateKeys.push(formatObjectRef(obj));
    byId.set(key, obj);
  }
  if (duplicateKeys.length > 0) {
    diffs.push(`objects duplicate id in ${labelB}: ${[...new Set(duplicateKeys)].join(", ")}`);
  }
  const seenA = new Set<string>();
  for (const oa of aObjs) {
    const key = objectKey(oa);
    const ref = formatObjectRef(oa);
    if (seenA.has(key)) {
      diffs.push(`objects duplicate id in ${labelA}: ${ref}`);
      continue;
    }
    seenA.add(key);
    const ob = byId.get(key);
    if (!ob) {
      diffs.push(`object[${ref}] missing in ${labelB}`);
      continue;
    }
    byId.delete(key);
    if (oa.kind !== ob.kind) {
      diffs.push(`object[${ref}].kind (${labelA}=${formatDiffValue(oa.kind)}, ${labelB}=${formatDiffValue(ob.kind)})`);
    }
    if (oa.label !== ob.label) {
      diffs.push(`object[${ref}].label (${labelA}=${formatDiffValue(oa.label)}, ${labelB}=${formatDiffValue(ob.label)})`);
    }
    const ba = oa.screenBounds;
    const bb = ob.screenBounds;
    if (Boolean(ba) !== Boolean(bb)) {
      diffs.push(`object[${ref}].screenBounds (${labelA}=${ba ? "present" : "missing"}, ${labelB}=${bb ? "present" : "missing"})`);
      continue;
    }
    if (ba && bb) {
      for (const field of ["x", "y", "w", "h"] as const) {
        let tolerance = oa.kind === "camera" ? PROJECTION_TOLERANCE : projectionTolerance;
        if (projectionTolerance === REPLAY_PROJECTION_TOLERANCE && (field === "w" || field === "h")) {
          tolerance = Math.min(tolerance, Math.max(ba[field], bb[field]) * 0.1);
        }
        if (valuesDiffer(ba[field], bb[field], tolerance)) {
          diffs.push(
            `object[${ref}].screenBounds.${field} (${labelA}=${formatDiffValue(ba[field], 4)}, ${labelB}=${formatDiffValue(bb[field], 4)})`,
          );
        }
      }
    }
  }
  for (const extra of byId.values()) {
    diffs.push(`object[${formatObjectRef(extra)}] unexpected in ${labelB}`);
  }
  return diffs;
}

function isNonDeterministicTelemetry(a: GameSnapshot, b: GameSnapshot, key: string): boolean {
  if (isFrameTimingKey(key)) {
    return [a.metrics[key], b.metrics[key]].every(v => v === undefined ||
      (typeof v === "number" && Number.isFinite(v) && v >= 0 &&
        (!RENDER_COUNTER_KEYS.has(key) || Number.isSafeInteger(v))));
  }
  if (!isClockMetricKey(key) && !isNonDeterministicAudioAmplitudeKey(key)) return false;
  // Allow clock and real-time hardware audio amplitude telemetry to be sampled sparsely or jitter
  // across runs, but keep string/boolean state and malformed numeric telemetry in the comparison.
  return [a.metrics[key], b.metrics[key]].every(value => value === undefined || Number.isFinite(value));
}

export function describeMetricsDiff(
  a: GameSnapshot,
  b: GameSnapshot,
  allowedKeys?: ReadonlySet<string>,
  labelA = "ctrl",
  labelB = "input",
  tolerance = 0,
): string[] {
  const diffs: string[] = [];
  const keys = [...(allowedKeys ?? new Set([...Object.keys(a.metrics), ...Object.keys(b.metrics)]))].sort();
  for (const k of keys) {
    const va = Object.hasOwn(a.metrics, k) ? a.metrics[k] : undefined;
    const vb = Object.hasOwn(b.metrics, k) ? b.metrics[k] : undefined;
    if (!isNonDeterministicTelemetry(a, b, k) && valuesDiffer(va, vb, tolerance)) {
      diffs.push(`metric.${k} (${labelA}=${formatDiffValue(va)}, ${labelB}=${formatDiffValue(vb)})`);
    }
  }
  return diffs;
}

export function describeInteractiveSnapshotDiff(
  a: GameSnapshot,
  b: GameSnapshot,
  labelA = "ctrl",
  labelB = "input",
  includeBaselineFields = false,
  projectionTolerance = PROJECTION_TOLERANCE,
  metricTolerance = 0,
): string[] {
  const diffs: string[] = [];
  if (includeBaselineFields && a.seed !== b.seed) {
    diffs.push(`seed (${labelA}=${a.seed}, ${labelB}=${b.seed})`);
  }
  if (a.phase !== b.phase) {
    diffs.push(`phase (${labelA}=${a.phase}, ${labelB}=${b.phase})`);
  }
  if (a.sceneId !== b.sceneId) {
    diffs.push(`sceneId (${labelA}=${a.sceneId}, ${labelB}=${b.sceneId})`);
  }
  diffs.push(...describeObjectsDiff(a, b, labelA, labelB, projectionTolerance));
  diffs.push(...describeMetricsDiff(a, b, undefined, labelA, labelB, metricTolerance));
  if (
    includeBaselineFields &&
    (a.recentEvents.length !== b.recentEvents.length ||
      !a.recentEvents.every((event, index) => event === b.recentEvents[index]))
  ) {
    diffs.push(
      `recentEvents (${labelA}=${JSON.stringify(a.recentEvents)}, ${labelB}=${JSON.stringify(b.recentEvents)})`,
    );
  }
  return diffs;
}

function interactiveSnapshotsDiffer(a: GameSnapshot, b: GameSnapshot, projectionTolerance: number): boolean {
  // A browser unlocking Web Audio on any gesture cannot establish that a
  // control worked. Keep these fields strict for baseline and restart checks.
  const gameplay = (s: GameSnapshot) => {
    const { audioUnlocked, audioContextState, audioCueCount, audioMuted, ...metrics } = s.metrics;
    return { ...s, metrics };
  };
  // Preserve the response noise floor. Same-tick baselines and restarts use exact metrics.
  return describeInteractiveSnapshotDiff(gameplay(a), gameplay(b), "ctrl", "input", false, projectionTolerance, 0.01).length > 0;
}

export const GENERIC_IDLE_REPLAY_BUDGET_MS = 4500;

const MISSING_BOUNDARY_CONTROL = "No same-tick control observation at the trusted input boundary";
const MISSING_POST_INPUT_CONTROL = "No same-tick control observations after trusted interactive input";

/** Recover sparse frame sampling without treating neighboring simulation ticks as evidence. */
export async function recoverGenericControlCoverage(
  result: { ok: boolean; reason?: string },
  mode: GameplayVerificationMode,
  control: DrainedTrajectory,
  active: DrainedTrajectory,
  controlStart: GameSnapshot | null,
  activeStart: GameSnapshot | null,
  delivery: InputDeliveryBoundary | null,
  collect: (targetTick: number) => Promise<{
    control: DrainedTrajectory;
    start: GameSnapshot | null;
    hostAudio?: HostAudioObservation | undefined;
  } | null>,
  maxTick = 120,
): Promise<{
  ok: boolean;
  reason?: string;
  recoveredControl?: DrainedTrajectory;
  recoveredIdleHostAudio?: HostAudioObservation;
  recoveredIdleHostAudioComplete?: boolean;
}> {
  if (mode !== "generic-interactive" || result.ok || !delivery || !controlStart || !activeStart ||
      (result.reason !== MISSING_BOUNDARY_CONTROL && result.reason !== MISSING_POST_INPUT_CONTROL)) return result;

  // Don't repeat a long session merely to obtain additional evidence.
  const targetTick = Math.min(maxTick, delivery.tick + 24, active.points.at(-1)?.tick ?? -1);
  if (targetTick < delivery.tick) return result;
  // Frame sampling can skip the same tick in one idle run. Merge only observed points from
  // independent runs with a shared verified pre-input baseline, never neighboring guesses.
  const controlsByTick = new Map(control.points.map(point => [point.tick, point]));
  const observed = new Map([[controlStart.tick, controlStart]]);
  for (const point of control.points) observed.set(point.tick, point.snapshot);
  const acceptedRetryHostAudios: (HostAudioObservation | undefined)[] = [];
  const summarizeRetryHostAudio = () => {
    if (acceptedRetryHostAudios.length === 0) return {};
    const merged = mergeHostAudioObservations(...acceptedRetryHostAudios);
    return merged
      ? { recoveredIdleHostAudio: merged, recoveredIdleHostAudioComplete: true }
      : { recoveredIdleHostAudioComplete: false };
  };
  let latest = result;
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = await collect(targetTick);
    if (!retry?.start || retry.control.violations.length > 0 || retry.start.phase !== "playing") continue;
    const startPoint = parseDrainedTrajectory([retry.start], [], mode).points[0];
    if (!startPoint) continue;
    let confirmsEarlyBaseline = false;
    for (const sample of [retry.start, ...retry.control.points.map(point => point.snapshot)]) {
      const first = observed.get(sample.tick);
      if (!first) continue;
      const diffs = describeInteractiveSnapshotDiff(first, sample, "ctrl", "replay", true, REPLAY_PROJECTION_TOLERANCE);
      if (diffs.length) {
        return {
          ok: false,
          reason: `Independent idle replays disagreed at the same simulation tick ${sample.tick}: ${formatSnapshotDiffSummary(diffs)}`,
        };
      }
      if (sample.tick <= delivery.tick && sample.phase === "playing") confirmsEarlyBaseline = true;
    }
    if (!confirmsEarlyBaseline) continue;
    acceptedRetryHostAudios.push(retry.hostAudio);
    for (const point of retry.control.points) {
      if (!observed.has(point.tick)) observed.set(point.tick, point.snapshot);
      if (!controlsByTick.has(point.tick)) controlsByTick.set(point.tick, point);
    }
    // Start snapshots are themselves exact observations; a replay may capture the boundary
    // as its first readable snapshot even if the RAF recorder skipped it.
    if (!observed.has(retry.start.tick)) observed.set(retry.start.tick, retry.start);
    if (!controlsByTick.has(retry.start.tick)) {
      controlsByTick.set(retry.start.tick, startPoint);
    }
    const combined: DrainedTrajectory = {
      points: [...controlsByTick.values()].sort((a, b) => a.tick - b.tick),
      violations: [],
    };
    const recovered = evaluateSameTickDifferential(combined, active, controlStart, activeStart, delivery, mode);
    if (recovered.ok) {
      return {
        ok: true,
        reason: "Exact same-tick input evidence confirmed by independent idle replay",
        recoveredControl: combined,
        ...summarizeRetryHostAudio(),
      };
    }
    // A demonstrated mismatch or zero movement is not a sampling gap; never retry it into a pass.
    if (recovered.reason !== MISSING_BOUNDARY_CONTROL && recovered.reason !== MISSING_POST_INPUT_CONTROL) {
      return { ...recovered, recoveredControl: combined, ...summarizeRetryHostAudio() };
    }
    latest = recovered;
  }
  return latest;
}

function evaluateInteractiveDifferential(
  ctrlPoints: readonly TrajectoryPoint[],
  inputPoints: readonly TrajectoryPoint[],
  ctrlStart: GameSnapshot,
  inputStart: GameSnapshot,
  delivery: InputDeliveryBoundary,
  mode: "sandbox-pointer" | "generic-interactive",
): { ok: boolean; reason?: string } {
  const controlByTick = new Map([[ctrlStart.tick, ctrlStart]]);
  for (const pt of ctrlPoints) controlByTick.set(pt.tick, pt.snapshot);
  const beforeInput = delivery.snapshot
    ? GameSnapshotSchema.safeParse(delivery.snapshot).data
    : inputPoints.find(pt => pt.tick === delivery.tick && pt.snapshot.phase === "playing")?.snapshot ??
      (inputStart.tick === delivery.tick ? inputStart : undefined);
  if (!beforeInput || beforeInput.tick !== delivery.tick || beforeInput.phase !== "playing") {
    return { ok: false, reason: "Missing pre-input state from the trusted input boundary" };
  }

  const projectionTolerance = mode === "generic-interactive" ? REPLAY_PROJECTION_TOLERANCE : PROJECTION_TOLERANCE;
  const baselineObservations = [
    inputStart,
    ...inputPoints.filter(pt => pt.tick < delivery.tick).map(pt => pt.snapshot),
    beforeInput,
  ];
  for (const input of baselineObservations) {
    const control = controlByTick.get(input.tick);
    if (control) {
      const diffs = describeInteractiveSnapshotDiff(control, input, "ctrl", "input", true, projectionTolerance);
      if (diffs.length > 0) {
        return {
          ok: false,
          reason: `Cold-start baseline state diverged before input at tick ${input.tick}: ${formatSnapshotDiffSummary(diffs)}`,
        };
      }
    }
  }

  if (!controlByTick.has(delivery.tick)) return { ok: false, reason: MISSING_BOUNDARY_CONTROL };

  const matchedTicks = new Set<number>();
  let previousInputEvents = delivery.recentEvents;
  for (const { snapshot, tick, recentEvents } of inputPoints) {
    if (tick < delivery.tick || (tick === delivery.tick && snapshot.phase === "playing")) continue;
    const control = controlByTick.get(tick);
    if (!control) continue;
    const added = appendedEvents(previousInputEvents, recentEvents);
    previousInputEvents = recentEvents;
    matchedTicks.add(tick);
    if (interactiveSnapshotsDiffer(snapshot, control, projectionTolerance) || added.some(event =>
      countOccurrences(recentEvents, event) > countOccurrences(control.recentEvents, event),
    )) return { ok: true };
  }
  return {
    ok: false,
    reason: matchedTicks.size === 0
      ? MISSING_POST_INPUT_CONTROL
      : `Real ${mode === "sandbox-pointer" ? "pointer/touch" : "interactive"} input produced zero observable phase, scene, object, metric, or event divergence across ${matchedTicks.size} matched post-input tick(s)`,
  };
}

function countOccurrences(list: readonly string[], item: string): number {
  let count = 0;
  for (const el of list) {
    if (el === item) count++;
  }
  return count;
}

/**
 * Exact Same-Tick Matched Differential (IDENTICAL cold-start conditions, ZERO interpolation,
 * ZERO silently dropped telemetry frames, DISTINCT tick counting!).
 */
export function evaluateSameTickDifferential(
  ctrl: DrainedTrajectory,
  input: DrainedTrajectory,
  snapCtrlStart: GameSnapshot | null,
  snapInputStart: GameSnapshot | null,
  inputDelivery: InputDeliveryBoundary | null,
  gameplayMode: GameplayVerificationMode = "action",
): { ok: boolean; reason?: string; detail?: string } {
  const allViolations = [...ctrl.violations, ...input.violations];
  if (allViolations.length > 0) {
    return {
      ok: false,
      reason: `Mandatory telemetry violation during run (${allViolations.length}): ${allViolations.slice(0, 3).join(" | ")}`,
    };
  }
  if (!snapCtrlStart || !snapInputStart) {
    return {
      ok: false,
      reason: "Missing initial playing snapshot for control or input run",
    };
  }
  if (!inputDelivery || !Number.isSafeInteger(inputDelivery.tick) || inputDelivery.tick < 0 ||
      !Array.isArray(inputDelivery.recentEvents) ||
      !inputDelivery.recentEvents.every((event) => typeof event === "string")) {
    return { ok: false, reason: "Missing first trusted gameplay input delivery tick" };
  }
  const effectiveInputStartTick = Math.max(snapInputStart.tick, inputDelivery.tick);
  if (
    snapCtrlStart.seed !== snapInputStart.seed ||
    snapCtrlStart.sceneId !== snapInputStart.sceneId ||
    snapCtrlStart.phase !== "playing" ||
    snapInputStart.phase !== "playing"
  ) {
    return {
      ok: false,
      reason: `Initial state inconsistency between control (seed=${snapCtrlStart.seed}, scene=${snapCtrlStart.sceneId}, phase=${snapCtrlStart.phase}) and input (seed=${snapInputStart.seed}, scene=${snapInputStart.sceneId}, phase=${snapInputStart.phase}) runs`,
    };
  }

  if (gameplayMode === "sandbox-pointer" || gameplayMode === "generic-interactive") {
    // Pointer sandboxes have the same evidentiary requirements as any interactive game.
    // Comparing a late active tick with the idle run's final (earlier) tick makes idle
    // simulation progress look like controls work even if every input is ignored.
    return evaluateInteractiveDifferential(ctrl.points, input.points, snapCtrlStart, snapInputStart, inputDelivery, gameplayMode);
  }

  const missingCtrlStart = missingRequiredMetrics(snapCtrlStart);
  const missingInputStart = missingRequiredMetrics(snapInputStart);
  if (missingCtrlStart.length > 0 || missingInputStart.length > 0) {
    return {
      ok: false,
      reason: `Initial playing snapshot missing mandatory telemetry metrics: ${[...new Set([...missingCtrlStart, ...missingInputStart])].join(", ")}`,
    };
  }

  // Verify cold-start baseline equivalence BEFORE input is applied so an initial offset
  // between runs can NEVER masquerade as input-driven divergence!
  const ctrlStartX = getFiniteMetric(snapCtrlStart, "playerX")!;
  const ctrlStartY = getFiniteMetric(snapCtrlStart, "playerY")!;
  const inStartX = getFiniteMetric(snapInputStart, "playerX")!;
  const inStartY = getFiniteMetric(snapInputStart, "playerY")!;
  const ctrlStartBoost = getFiniteMetric(snapCtrlStart, "boostCharge")!;
  const inStartBoost = getFiniteMetric(snapInputStart, "boostCharge")!;
  const ctrlStartScore = getFiniteMetric(snapCtrlStart, "score")!;
  const inStartScore = getFiniteMetric(snapInputStart, "score")!;
  const ctrlStartRings = getFiniteMetric(snapCtrlStart, "ringsPassed")!;
  const inStartRings = getFiniteMetric(snapInputStart, "ringsPassed")!;
  const ctrlStartHull = getFiniteMetric(snapCtrlStart, "hull")!;
  const inStartHull = getFiniteMetric(snapInputStart, "hull")!;
  const ctrlStartUpgrades = getFiniteMetric(snapCtrlStart, "upgradeCount")!;
  const inStartUpgrades = getFiniteMetric(snapInputStart, "upgradeCount")!;

  const startDx = Math.abs(inStartX - ctrlStartX);
  const startDy = Math.abs(inStartY - ctrlStartY);
  const startDBoost = Math.abs(inStartBoost - ctrlStartBoost);
  // Allow slight Y progression if initial snapshot tick differs by a couple of ticks after start,
  // while comparing identical early ticks strictly if both runs captured them!
  const tickGap = Math.abs(snapInputStart.tick - snapCtrlStart.tick);
  const maxAllowedStartDy = 4 + tickGap * 8;
  if (
    startDx > 4 ||
    startDy > maxAllowedStartDy ||
    startDBoost > 0.06 ||
    ctrlStartScore !== inStartScore ||
    ctrlStartRings !== inStartRings ||
    ctrlStartHull !== inStartHull ||
    ctrlStartUpgrades !== inStartUpgrades
  ) {
    const divergedFields: string[] = [];
    if (startDx > 4) divergedFields.push(`metric.playerX (ctrl=${formatDiffValue(ctrlStartX)}, input=${formatDiffValue(inStartX)})`);
    if (startDy > maxAllowedStartDy) divergedFields.push(`metric.playerY (ctrl=${formatDiffValue(ctrlStartY)}, input=${formatDiffValue(inStartY)})`);
    if (startDBoost > 0.06) divergedFields.push(`metric.boostCharge (ctrl=${formatDiffValue(ctrlStartBoost)}, input=${formatDiffValue(inStartBoost)})`);
    if (ctrlStartScore !== inStartScore) divergedFields.push(`metric.score (ctrl=${ctrlStartScore}, input=${inStartScore})`);
    if (ctrlStartRings !== inStartRings) divergedFields.push(`metric.ringsPassed (ctrl=${ctrlStartRings}, input=${inStartRings})`);
    if (ctrlStartHull !== inStartHull) divergedFields.push(`metric.hull (ctrl=${ctrlStartHull}, input=${inStartHull})`);
    if (ctrlStartUpgrades !== inStartUpgrades) divergedFields.push(`metric.upgradeCount (ctrl=${ctrlStartUpgrades}, input=${inStartUpgrades})`);
    return {
      ok: false,
      reason: `Cold-start baseline state diverged before input (startDx=${startDx.toFixed(2)}, startDy=${startDy.toFixed(2)}, startDBoost=${startDBoost.toFixed(2)}, score=${ctrlStartScore}/${inStartScore}, tickGap=${tickGap}): ${formatSnapshotDiffSummary(divergedFields)}`,
    };
  }

  if (ctrl.points.length < 3 || input.points.length < 3) {
    return {
      ok: false,
      reason: `Insufficient telemetry samples with all required metrics (${REQUIRED_GAMEPLAY_NUMERIC_METRICS.join(", ")}) for exact same-tick differential (ctrl=${ctrl.points.length}, input=${input.points.length})`,
    };
  }

  const ctrlByTick = new Map<number, TrajectoryPoint>();
  for (const pt of ctrl.points) {
    if (!ctrlByTick.has(pt.tick)) {
      ctrlByTick.set(pt.tick, pt);
    }
  }

  // Verify trustworthy pre-input baseline anchor at `snapInputStart.tick` (exact same-tick control
  // sample, identical start snapshot tick, or tightly bounded control bracket) so an unanchored
  // constant offset can NEVER masquerade as input divergence!
  const ctrlAtInStart = ctrlByTick.get(snapInputStart.tick);
  let sameRefStart: { x: number; y: number; boost: number } | null = null;
  if (ctrlAtInStart) {
    const refDx = Math.abs(inStartX - ctrlAtInStart.x);
    const refDy = Math.abs(inStartY - ctrlAtInStart.y);
    const refDBoost = Math.abs(inStartBoost - ctrlAtInStart.boostCharge);
    if (refDx > 4 || refDy > 6 || refDBoost > 0.06) {
      const divergedFields: string[] = [];
      if (refDx > 4) divergedFields.push(`metric.playerX (ctrl=${formatDiffValue(ctrlAtInStart.x)}, input=${formatDiffValue(inStartX)})`);
      if (refDy > 6) divergedFields.push(`metric.playerY (ctrl=${formatDiffValue(ctrlAtInStart.y)}, input=${formatDiffValue(inStartY)})`);
      if (refDBoost > 0.06) divergedFields.push(`metric.boostCharge (ctrl=${formatDiffValue(ctrlAtInStart.boostCharge)}, input=${formatDiffValue(inStartBoost)})`);
      return {
        ok: false,
        reason: `Pre-input baseline diverged at input start tick ${snapInputStart.tick} (dx=${refDx.toFixed(2)}, dy=${refDy.toFixed(2)}, dBoost=${refDBoost.toFixed(2)}): ${formatSnapshotDiffSummary(divergedFields)}`,
      };
    }
    sameRefStart = {
      x: ctrlAtInStart.x,
      y: ctrlAtInStart.y,
      boost: ctrlAtInStart.boostCharge,
    };
  } else if (snapCtrlStart.tick === snapInputStart.tick) {
    // Already validated `startDx <= 4`, `startDy <= 4`, `startDBoost <= 0.06` at exact same tick above.
    sameRefStart = { x: ctrlStartX, y: ctrlStartY, boost: ctrlStartBoost };
  } else {
    // Require a tightly bounded bracket `[prevCtrl, nextCtrl]` surrounding `snapInputStart.tick`
    // (incorporating `snapCtrlStart` as a known zero-input control point if it precedes `snapInputStart`).
    type AnchorPt = { tick: number; x: number; y: number; boostCharge: number };
    const ctrlAnchors: AnchorPt[] = ctrl.points.map((pt) => ({
      tick: pt.tick,
      x: pt.x,
      y: pt.y,
      boostCharge: pt.boostCharge,
    }));
    if (!ctrlByTick.has(snapCtrlStart.tick)) {
      ctrlAnchors.push({
        tick: snapCtrlStart.tick,
        x: ctrlStartX,
        y: ctrlStartY,
        boostCharge: ctrlStartBoost,
      });
    }
    ctrlAnchors.sort((a, b) => a.tick - b.tick);

    let prevCtrl: AnchorPt | undefined;
    let nextCtrl: AnchorPt | undefined;
    for (const pt of ctrlAnchors) {
      if (pt.tick < snapInputStart.tick) prevCtrl = pt;
      else if (pt.tick > snapInputStart.tick && !nextCtrl) nextCtrl = pt;
    }

    if (!prevCtrl || !nextCtrl) {
      return {
        ok: false,
        reason: `Missing trustworthy pre-input control anchor at input start tick ${snapInputStart.tick} (no exact control sample or surrounding control bracket)`,
      };
    }
    const bracketSpan = nextCtrl.tick - prevCtrl.tick;
    if (bracketSpan > 12) {
      return {
        ok: false,
        reason: `Pre-input control bracket [${prevCtrl.tick}..${nextCtrl.tick}] is too wide (span=${bracketSpan} > 12) to anchor input start tick ${snapInputStart.tick}`,
      };
    }
    const minX = Math.min(prevCtrl.x, nextCtrl.x) - 4;
    const maxX = Math.max(prevCtrl.x, nextCtrl.x) + 4;
    const minY = Math.min(prevCtrl.y, nextCtrl.y) - 6;
    const maxY = Math.max(prevCtrl.y, nextCtrl.y) + 6;
    const minB = Math.min(prevCtrl.boostCharge, nextCtrl.boostCharge) - 0.06;
    const maxB = Math.max(prevCtrl.boostCharge, nextCtrl.boostCharge) + 0.06;
    const frac = (snapInputStart.tick - prevCtrl.tick) / bracketSpan;
    const expectedX = prevCtrl.x + (nextCtrl.x - prevCtrl.x) * frac;
    const expectedY = prevCtrl.y + (nextCtrl.y - prevCtrl.y) * frac;
    const expectedB = prevCtrl.boostCharge + (nextCtrl.boostCharge - prevCtrl.boostCharge) * frac;
    if (
      inStartX < minX ||
      inStartX > maxX ||
      inStartY < minY ||
      inStartY > maxY ||
      inStartBoost < minB ||
      inStartBoost > maxB ||
      Math.abs(inStartX - expectedX) > 4 ||
      Math.abs(inStartY - expectedY) > 6 ||
      Math.abs(inStartBoost - expectedB) > 0.06
    ) {
      return {
        ok: false,
        reason: `Pre-input baseline diverged outside bounded control bracket [${prevCtrl.tick}..${nextCtrl.tick}] at input start tick ${snapInputStart.tick}`,
      };
    }
  }

  // Treat the delivery tick as part of the baseline. Only subsequent ticks can establish a response.
  let previousInputEvents = inputDelivery.recentEvents;
  for (const pt of input.points) {
    if (pt.tick > effectiveInputStartTick) continue;
    if (pt.tick >= inputDelivery.tick) previousInputEvents = pt.recentEvents;
    const baseline = ctrlByTick.get(pt.tick);
    if (!baseline) continue;
    const earlyDx = Math.abs(pt.x - baseline.x);
    const earlyDy = Math.abs(pt.y - baseline.y);
    const earlyDBoost = Math.abs(pt.boostCharge - baseline.boostCharge);
    const divergedStateKeys = ["score", "hull", "maxHull", "ringsPassed", "upgradeCount"].filter(
      (metric) => pt.snapshot.metrics[metric] !== baseline.snapshot.metrics[metric],
    );
    if (earlyDx > 4 || earlyDy > 6 || earlyDBoost > 0.06 || divergedStateKeys.length > 0) {
      const divergedFields: string[] = [];
      if (earlyDx > 4) divergedFields.push(`metric.playerX (ctrl=${formatDiffValue(baseline.x)}, input=${formatDiffValue(pt.x)})`);
      if (earlyDy > 6) divergedFields.push(`metric.playerY (ctrl=${formatDiffValue(baseline.y)}, input=${formatDiffValue(pt.y)})`);
      if (earlyDBoost > 0.06) divergedFields.push(`metric.boostCharge (ctrl=${formatDiffValue(baseline.boostCharge)}, input=${formatDiffValue(pt.boostCharge)})`);
      for (const metric of divergedStateKeys) {
        divergedFields.push(
          `metric.${metric} (ctrl=${formatDiffValue(baseline.snapshot.metrics[metric])}, input=${formatDiffValue(pt.snapshot.metrics[metric])})`,
        );
      }
      return {
        ok: false,
        reason: `Pre-input baseline diverged at matched pre-input tick ${pt.tick} (dx=${earlyDx.toFixed(2)}, dy=${earlyDy.toFixed(2)}, dBoost=${earlyDBoost.toFixed(2)}): ${formatSnapshotDiffSummary(divergedFields)}`,
      };
    }
  }

  let bestDx = 0;
  let bestDy = 0;
  let bestDBoost = 0;
  const matchedTickSet = new Set<number>();
  let inputBoostEvent = false;
  const minPostInputTick = Math.max(8, effectiveInputStartTick + 1);

  for (const pt of input.points) {
    if (pt.tick <= effectiveInputStartTick) continue;
    const added = appendedEvents(previousInputEvents, pt.recentEvents);
    previousInputEvents = pt.recentEvents;
    if (pt.tick < minPostInputTick) continue;
    const baseline = ctrlByTick.get(pt.tick);
    if (!baseline) continue;
    matchedTickSet.add(pt.tick);
    if (sameRefStart) {
      // Both origins are at the EXACT SAME pre-input tick -> relative displacement eliminates any tiny sub-threshold jitter!
      const inDispX = pt.x - inStartX;
      const ctrlDispX = baseline.x - sameRefStart.x;
      const inDispY = pt.y - inStartY;
      const ctrlDispY = baseline.y - sameRefStart.y;
      bestDx = Math.max(bestDx, Math.abs(inDispX - ctrlDispX));
      bestDy = Math.max(bestDy, Math.abs(inDispY - ctrlDispY));
      bestDBoost = Math.max(
        bestDBoost,
        (baseline.boostCharge - sameRefStart.boost) - (pt.boostCharge - inStartBoost),
      );
    } else {
      // Tightly bracketed pre-input anchor: compare DIRECTLY at exact post-input matched tick.
      bestDx = Math.max(bestDx, Math.abs(pt.x - baseline.x));
      bestDy = Math.max(bestDy, Math.abs(pt.y - baseline.y));
      bestDBoost = Math.max(bestDBoost, baseline.boostCharge - pt.boostCharge);
    }
    if (added.includes("boost") && !baseline.recentEvents.includes("boost")) {
      inputBoostEvent = true;
    }
  }

  if (matchedTickSet.size < 2) {
    return {
      ok: false,
      reason: `Insufficient evidence: need two distinct exact matching simulation ticks at or after tick ${minPostInputTick} ` +
        `(matchedDistinct=${matchedTickSet.size}). Increase the observation budget before judging input response.`,
    };
  }

  if (bestDx >= 8 || bestDy >= 14 || bestDBoost >= 0.08 || inputBoostEvent) {
    return { ok: true, detail: `matchedDistinct=${matchedTickSet.size}, maxDx=${bestDx.toFixed(2)}, maxDy=${bestDy.toFixed(2)}` };
  }

  return {
    ok: false,
    reason: `Real input produced zero divergence from identical cold-start zero-input baseline across ${matchedTickSet.size} distinct matched tick(s) (maxDx=${bestDx.toFixed(2)}, maxDy=${bestDy.toFixed(2)}, maxDBoost=${bestDBoost.toFixed(2)})`,
  };
}

function isApplicableRetainedAudioUnlockProof(
  proof: GestureAudioUnlockProof | undefined,
  inEnd: GameSnapshot,
  expectedSeed: number,
  expectedSceneId: string,
): proof is GestureAudioUnlockProof {
  if (!proof || proof.verified !== true || proof.provenance !== "pre_restart_gesture_unlock") return false;
  if (proof.seed !== expectedSeed || proof.sceneId !== expectedSceneId) return false;
  if (proof.initialContextState !== "locked" && proof.initialContextState !== "suspended") return false;
  if (proof.unlockedContextState !== "running") return false;
  if (proof.matchedTicks < 1 || proof.audioCueCount <= 0 || proof.audioPeakDelta <= 0) return false;
  return (
    inEnd.seed === expectedSeed &&
    inEnd.sceneId === expectedSceneId &&
    inEnd.metrics.audioUnlocked === true &&
    inEnd.metrics.audioContextState === "running" &&
    inEnd.metrics.audioMuted === false
  );
}

/**
 * Projects ONLY the proven platform audio unlock transition on a shallow copy for restart
 * comparison against cold-start control. Never touches generic comparators, custom metrics,
 * cue counts, player mute preferences, missing keys, or running->locked regressions.
 */
function projectRetainedAudioUnlockForRestart(
  cold: GameSnapshot,
  postRestart: GameSnapshot,
  proof: GestureAudioUnlockProof | undefined,
): GameSnapshot {
  if (!proof) return postRestart;
  if (
    !Object.hasOwn(cold.metrics, "audioUnlocked") ||
    !Object.hasOwn(cold.metrics, "audioContextState") ||
    !Object.hasOwn(cold.metrics, "audioMuted") ||
    !Object.hasOwn(postRestart.metrics, "audioUnlocked") ||
    !Object.hasOwn(postRestart.metrics, "audioContextState") ||
    !Object.hasOwn(postRestart.metrics, "audioMuted")
  ) {
    return postRestart;
  }
  if (
    cold.metrics.audioUnlocked !== false ||
    cold.metrics.audioContextState !== proof.initialContextState ||
    cold.metrics.audioMuted !== proof.initialMuted ||
    postRestart.metrics.audioUnlocked !== true ||
    postRestart.metrics.audioContextState !== "running" ||
    postRestart.metrics.audioMuted !== false
  ) {
    return postRestart;
  }
  return {
    ...postRestart,
    metrics: {
      ...postRestart.metrics,
      audioUnlocked: cold.metrics.audioUnlocked,
      audioContextState: cold.metrics.audioContextState,
      ...(proof.initialMuted ? { audioMuted: cold.metrics.audioMuted } : {}),
    },
  };
}

// A queued reward can land one step earlier or later. Require the same
// transition in both runs, bracketed by agreeing consecutive samples.
// A persistent offset, extra reward, or missing neighbor is not timing skew.
function shiftedScoreTransition(
  points: readonly TrajectoryPoint[],
  index: number,
  control: ReadonlyMap<number, TrajectoryPoint>,
): boolean {
  const { tick, score } = points[index]!;
  const prev = points[index - 1], next = points[index + 1];
  if (prev?.tick !== tick - 1 || next?.tick !== tick + 1 ||
      control.get(prev.tick)?.score !== prev.score || control.get(next.tick)?.score !== next.score) return false;
  const baseline = control.get(tick)?.score;
  return (score === prev.score && baseline === next.score) || (score === next.score && baseline === prev.score);
}

export function evaluateRestartCleanliness(
  inStart: GameSnapshot | null,
  inEnd: GameSnapshot | null,
  afterRestart: GameSnapshot | null,
  ctrlPoints: readonly TrajectoryPoint[],
  postRestartDrained: RestartTrajectory,
  expectedSeed: number,
  expectedSceneId: string,
  gameplayMode: GameplayVerificationMode = "action",
  gestureAudioUnlock?: GestureAudioUnlockProof,
): { ok: boolean; reason?: string; detail?: string } {
  if (postRestartDrained.violations.length > 0) {
    return {
      ok: false,
      reason: `Mandatory telemetry violation after restart: ${postRestartDrained.violations.slice(0, 3).join(" | ")}`,
    };
  }
  if (!inStart || !inEnd || !afterRestart) {
    return { ok: false, reason: "window.__PRESSMAKE__ snapshot unavailable for restart verification" };
  }
  if (afterRestart.seed !== expectedSeed || afterRestart.sceneId !== expectedSceneId) {
    return {
      ok: false,
      reason: `Restart mutated seed/scene: got (seed=${afterRestart.seed}, scene=${afterRestart.sceneId}), expected (seed=${expectedSeed}, scene=${expectedSceneId})`,
    };
  }
  const verifiedRetainedUnlock = isApplicableRetainedAudioUnlockProof(
    gestureAudioUnlock,
    inEnd,
    expectedSeed,
    expectedSceneId,
  )
    ? gestureAudioUnlock
    : undefined;
  if (gameplayMode === "sandbox-pointer") {
    if (afterRestart.phase !== "playing" && afterRestart.phase !== "menu") {
      return { ok: false, reason: `Unexpected phase after restart: ${afterRestart.phase}` };
    }
    if (afterRestart.tick >= inEnd.tick) {
      return {
        ok: false,
        reason: `Simulation tick did not reset on restart (before=${inEnd.tick}, after=${afterRestart.tick})`,
      };
    }
    if (ctrlPoints.length < 2 || postRestartDrained.points.length < 1) {
      return {
        ok: false,
        reason: `Insufficient post-restart sandbox samples to verify clean reset (ctrl=${ctrlPoints.length}, postRestart=${postRestartDrained.points.length})`,
      };
    }
    for (const pt of postRestartDrained.points) {
      if (pt.snapshot.seed !== expectedSeed || pt.snapshot.sceneId !== expectedSceneId) {
        return {
          ok: false,
          reason: `Post-restart gameplay drifted seed/scene at tick ${pt.tick}`,
        };
      }
    }
    const controlByTick = new Map(ctrlPoints.map(point => [point.tick, point.snapshot]));
    let compared = 0;
    for (const point of postRestartDrained.points) {
      if (point.snapshot.phase !== "playing") continue;
      const clean = controlByTick.get(point.tick);
      if (!clean) continue;
      compared++;
      const restartDiffs = describeInteractiveSnapshotDiff(
        clean,
        projectRetainedAudioUnlockForRestart(clean, point.snapshot, verifiedRetainedUnlock),
        "ctrl",
        "postRestart",
        false,
      );
      if (restartDiffs.length > 0) {
        return {
          ok: false,
          reason: `Post-restart gameplay state diverged from clean baseline at tick ${point.tick}: ${formatSnapshotDiffSummary(restartDiffs)}`,
        };
      }
    }
    if (!compared) {
      return { ok: false, reason: "No same-tick control observations in playing phase after sandbox restart" };
    }
    return { ok: true };
  }
  if (gameplayMode === "generic-interactive") {
    if (afterRestart.phase !== "playing" && afterRestart.phase !== "menu") {
      return { ok: false, reason: `Unexpected phase after restart: ${afterRestart.phase}` };
    }
    if (afterRestart.tick >= inEnd.tick) {
      return {
        ok: false,
        reason: `Simulation tick did not reset on restart (before=${inEnd.tick}, after=${afterRestart.tick})`,
      };
    }
    if (ctrlPoints.length < 1 || postRestartDrained.points.length < 1) {
      return {
        ok: false,
        reason: `Insufficient post-restart telemetry samples to verify clean reset (ctrl=${ctrlPoints.length}, postRestart=${postRestartDrained.points.length})`,
      };
    }
    for (const pt of postRestartDrained.points) {
      if (pt.snapshot.seed !== expectedSeed || pt.snapshot.sceneId !== expectedSceneId) {
        return {
          ok: false,
          reason: `Post-restart gameplay drifted seed/scene at tick ${pt.tick}`,
        };
      }
    }
    const startScore = getFiniteMetric(inStart, "score");
    const afterScore = getFiniteMetric(afterRestart, "score");
    if (startScore !== null && afterScore !== null && Math.abs(afterScore - startScore) > 0.01) {
      return {
        ok: false,
        reason: `Score failed to reset to baseline after restart (baseline=${startScore}, got=${afterScore})`,
      };
    }
    const ctrlByTick = new Map<number, TrajectoryPoint>();
    for (const pt of ctrlPoints) {
      if (!ctrlByTick.has(pt.tick)) ctrlByTick.set(pt.tick, pt);
    }
    for (const { snapshot, tick } of postRestartDrained.points) {
      const baseline = ctrlByTick.get(tick)?.snapshot;
      if (!baseline || baseline.phase !== "playing" || snapshot.phase !== "playing") continue;
      const diffs = describeInteractiveSnapshotDiff(
        baseline,
        projectRetainedAudioUnlockForRestart(baseline, snapshot, verifiedRetainedUnlock),
        "ctrl",
        "postRestart",
        false,
        REPLAY_PROJECTION_TOLERANCE,
      );
      if (diffs.length > 0) {
        return {
          ok: false,
          reason: `Post-restart object identities or state diverged from clean baseline at tick ${tick}: ${formatSnapshotDiffSummary(diffs)}`,
        };
      }
    }
    const postEnd = postRestartDrained.points[postRestartDrained.points.length - 1]!.snapshot;
    const baselineRef = ctrlByTick.get(postEnd.tick)?.snapshot;
    if (!baselineRef) {
      return {
        ok: false,
        reason: `Insufficient restart evidence: no exact control sample at end tick ${postEnd.tick} (lastControlTick=${ctrlPoints.at(-1)?.tick})`,
      };
    }
    const postRestartObjDiffs = describeObjectsDiff(baselineRef, postEnd, "ctrl", "postRestart", REPLAY_PROJECTION_TOLERANCE);
    if (postRestartObjDiffs.length > 0) {
      return {
        ok: false,
        reason: `Post-restart object identities or state diverged from clean baseline at tick ${postEnd.tick} (baselineTick=${baselineRef.tick}): ${formatSnapshotDiffSummary(postRestartObjDiffs)}`,
      };
    }
    const metricDiffs = describeMetricsDiff(
      baselineRef,
      projectRetainedAudioUnlockForRestart(baselineRef, postEnd, verifiedRetainedUnlock),
      undefined,
      "ctrl",
      "postRestart",
    );
    if (metricDiffs.length > 0) {
      return {
        ok: false,
        reason: `Post-restart metrics diverged from clean baseline at tick ${postEnd.tick} (baselineTick=${baselineRef.tick}): ${formatSnapshotDiffSummary(metricDiffs)}`,
      };
    }
    // A frozen restart can still share an early sample with the idle run.
    // Require the same endpoint requested by the recorder for ticking games.
    const controlEnd = ctrlPoints.at(-1)!.tick;
    // A menu snapshot can precede the actual Start gesture by many ticks.
    // Keep the recorder's target even when retrying against a recovered control.
    const target = postRestartDrained.restartTargetTick ??
      postRestartRecordingEndTick(afterRestart.phase === "menu" ? 0 : afterRestart.tick, controlEnd);
    if ((postRestartDrained.restartTargetTick !== undefined || controlEnd >= target) && postEnd.tick < target) {
      return { ok: false, reason: `Insufficient restart evidence: reached tick ${postEnd.tick}, expected at least ${target}` };
    }
    return { ok: true, detail: `matchedEndTick=${postEnd.tick}` };
  }
  const missingStart = missingRequiredMetrics(inStart);
  const missingEnd = missingRequiredMetrics(inEnd);
  const missingAfter = missingRequiredMetrics(afterRestart);
  if (missingStart.length > 0 || missingEnd.length > 0 || missingAfter.length > 0) {
    return {
      ok: false,
      reason: `Missing required metrics for restart verification: ${[...new Set([...missingStart, ...missingEnd, ...missingAfter])].join(", ")}`,
    };
  }

  const movedDist = Math.hypot(
    getFiniteMetric(inEnd, "playerX")! - getFiniteMetric(inStart, "playerX")!,
    getFiniteMetric(inEnd, "playerY")! - getFiniteMetric(inStart, "playerY")!,
  );
  const inScore = getFiniteMetric(inEnd, "score")!;
  const inBoost = getFiniteMetric(inEnd, "boostCharge")!;
  const stateMutated = inEnd.tick >= 12 && (inScore > 0 || movedDist > 20 || inBoost < 0.95);
  if (!stateMutated) {
    return {
      ok: false,
      reason: `Insufficient gameplay state progression before restart (tick=${inEnd.tick}, score=${inScore}, movedDist=${movedDist.toFixed(1)})`,
    };
  }

  if (afterRestart.phase !== "playing" && afterRestart.phase !== "menu") {
    return { ok: false, reason: `Unexpected phase after restart: ${afterRestart.phase}` };
  }

  const score = getFiniteMetric(afterRestart, "score")!;
  const ringsPassed = getFiniteMetric(afterRestart, "ringsPassed")!;
  const hull = getFiniteMetric(afterRestart, "hull")!;
  const maxHull = getFiniteMetric(afterRestart, "maxHull")!;
  const upgradeCount = getFiniteMetric(afterRestart, "upgradeCount")!;
  const boostCharge = getFiniteMetric(afterRestart, "boostCharge")!;

  if (score !== 0) {
    return { ok: false, reason: `Score failed to reset to 0 after restart (got ${score})` };
  }
  if (ringsPassed !== 0) {
    return { ok: false, reason: `ringsPassed failed to reset to 0 after restart (got ${ringsPassed})` };
  }
  if (hull !== maxHull) {
    return { ok: false, reason: `Hull failed to restore to maxHull (${hull}/${maxHull})` };
  }
  if (upgradeCount !== 0) {
    return { ok: false, reason: `upgradeCount failed to reset to 0 (got ${upgradeCount})` };
  }
  if (boostCharge < 0.9) {
    return { ok: false, reason: `boostCharge failed to reset after restart (got ${boostCharge})` };
  }
  if (afterRestart.tick >= inEnd.tick) {
    return {
      ok: false,
      reason: `Simulation tick did not reset on restart (before=${inEnd.tick}, after=${afterRestart.tick})`,
    };
  }

  const startX = getFiniteMetric(inStart, "playerX")!;
  const startY = getFiniteMetric(inStart, "playerY")!;
  const afterX = getFiniteMetric(afterRestart, "playerX")!;
  const afterY = getFiniteMetric(afterRestart, "playerY")!;
  const restartDist = Math.hypot(afterX - startX, afterY - startY);
  if (movedDist > 40 && restartDist >= movedDist * 0.85) {
    return {
      ok: false,
      reason: `Player position failed to reset near spawn (movedDist=${movedDist.toFixed(1)}, restartDist=${restartDist.toFixed(1)})`,
    };
  }

  if (ctrlPoints.length < 3 || postRestartDrained.points.length < 2) {
    return {
      ok: false,
      reason: `Insufficient post-restart trajectory samples to verify baseline dynamics (ctrl=${ctrlPoints.length}, postRestart=${postRestartDrained.points.length})`,
    };
  }
  const ctrlByTick = new Map<number, TrajectoryPoint>();
  for (const pt of ctrlPoints) {
    if (!ctrlByTick.has(pt.tick)) ctrlByTick.set(pt.tick, pt);
  }
  const matchedPostRestartTicks = new Set<number>();
  for (const [index, pt] of postRestartDrained.points.entries()) {
    if (pt.snapshot.seed !== expectedSeed || pt.snapshot.sceneId !== expectedSceneId) {
      return {
        ok: false,
        reason: `Post-restart gameplay drifted seed/scene at tick ${pt.tick}: got (seed=${pt.snapshot.seed}, scene=${pt.snapshot.sceneId}), expected (seed=${expectedSeed}, scene=${expectedSceneId})`,
      };
    }
    const baseline = ctrlByTick.get(pt.tick);
    if (!baseline) continue;
    if (pt.score !== baseline.score && !shiftedScoreTransition(postRestartDrained.points, index, ctrlByTick)) {
      return { ok: false, reason: `Post-restart score diverged at tick ${pt.tick} (ctrl=${baseline.score}, postRestart=${pt.score})` };
    }
    if (pt.tick < 8) continue;
    if (pt.tick >= (postRestartDrained.liveTick ?? 0)) matchedPostRestartTicks.add(pt.tick);
    const dx = Math.abs(pt.x - baseline.x);
    const dy = Math.abs(pt.y - baseline.y);
    if (dx > 6 || dy > 12) {
      const divergedFields: string[] = [];
      if (dx > 6) divergedFields.push(`metric.playerX (ctrl=${formatDiffValue(baseline.x)}, postRestart=${formatDiffValue(pt.x)})`);
      if (dy > 12) divergedFields.push(`metric.playerY (ctrl=${formatDiffValue(baseline.y)}, postRestart=${formatDiffValue(pt.y)})`);
      return {
        ok: false,
        reason: `Post-restart zero-input dynamics diverged from cold-start baseline at tick ${pt.tick} (dx=${dx.toFixed(2)}, dy=${dy.toFixed(2)}): ${formatSnapshotDiffSummary(divergedFields)} — state leaked across restart`,
      };
    }
  }
  if (matchedPostRestartTicks.size < 2) {
    return {
      ok: false,
      reason: `Insufficient distinct exact matching ticks between post-restart run and cold-start baseline (matchedDistinct=${matchedPostRestartTicks.size})`,
    };
  }

  return { ok: true, detail: `beforeTick=${inEnd.tick}, beforeScore=${inScore}, resetTick=${afterRestart.tick}, resetScore=${score}, movedDist=${movedDist.toFixed(2)}, matchedDistinct=${matchedPostRestartTicks.size}` };
}

/**
 * Formats an evidence path relative to `evidenceBaseDir` (POSIX separators) when supplied so
 * evidence records stay valid even if the user moves or copies the project across machines/OSes!
 */
export function formatStoredEvidencePath(absPath: string, evidenceBaseDir?: string): string {
  if (!evidenceBaseDir) return absPath;
  const rel = path.relative(path.resolve(evidenceBaseDir), path.resolve(absPath));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return absPath;
  }
  return rel.split(path.sep).join("/");
}

/** A failed navigation never ran the game checks that depend on that document. */
export function navigationFailure(
  viewportId: AssertionResult["viewportId"], phase: "control" | "input", error: unknown,
): AssertionResult {
  const detail = error instanceof Error ? error.message : String(error);
  // Playwright appends URLs, query parameters and a multi-line call log.
  const cause = detail.match(/net::ERR_[A-Z0-9_]+/)?.[0] ??
    detail.split(/[\r\n]/, 1)[0]!.replace(/\b\w+:\/\/\S+/g, "[url]").slice(0, 240);
  return {
    id: "playtest_navigation", viewportId, name: "Load the sealed " + phase + " page",
    mandatory: true, passed: false,
    message: `${phase} navigation failed: ${cause || "unknown navigation error"}. ` +
      (phase === "control" ? "Boot, input, restart and quality not measured." : "Input, restart and quality not measured."),
  };
}

/**
 * Shared final evidence builder & authoritative `evaluatePromotionGate` runner used by
 * BOTH PlaywrightPlaytestRunner and ElectronPlaytestRunner!
 */
export function finalizeGatedEvidence(params: {
  evidenceId: string;
  artifactDigestHex: string;
  suiteVersion: string;
  profile: PlaytestProfile;
  seed: number;
  startSceneId: string;
  environments: RuntimeEnvironmentInfo[];
  assertions: AssertionResult[];
  contactSheetPaths: string[];
  tracePath: string;
  consoleErrors: string[];
  waivedConsoleErrors: string[];
  pageErrors: string[];
  allViewportsDetectedHook: boolean;
  durationMs: number;
  evidenceBaseDir?: string;
  qualityRuns?: ViewportQuality[];
  visualAssessment?: VisualAssessment;
  visualReviewEvidence?: VisualReviewEvidenceManifest;
  visualReviewManifests?: VisualReviewEvidenceManifest[];
  gpuCapabilityProbe?: GpuCapabilityProbe;
  uiCraft?: import("@pressmake/protocol").UiCraftReport;
  gestureProbeEvidence?: readonly import("@pressmake/protocol").MobileGestureProbeEvidence[];
  terminalEvidence?: readonly TerminalOutcomeRunEvidence[];
  wheelRotationEvidence?: readonly WheelRotationEvidence[];
}): PlaytestEvidence {
  const hookDetected = params.allViewportsDetectedHook && params.environments.length > 0;
  const smokeAuthorized = Boolean(params.profile.allowSmokePromotion);
  const hasErrors = params.pageErrors.length > 0 || params.consoleErrors.length > 0;
  const actionVerified = (viewport: string) =>
    ["real_input_moves_player", "representative_action_replayed"].every(id => params.assertions.some(assertion =>
      assertion.id === id && assertion.viewportId === viewport && assertion.mandatory && assertion.passed));
  const metric = params.profile.experienceProbe?.metric;
  const qualityRuns = (params.qualityRuns ?? []).map(run => ({
    ...run,
    runtime: {
      ...run.runtime,
      localizedInteractionVerified: Boolean(metric && run.frames.localizedInputExercised && actionVerified(run.viewport)),
      surfaceFeedbackVerified: metric?.name === "surfaceFeedback" && metric.equals === true && actionVerified(run.viewport),
    },
  }));
  const assertions = [...params.assertions];
  const uiLayoutAudit: NonNullable<PlaytestEvidence["uiLayoutAudit"]> = [];
  if (params.profile.requireAudioResponse !== false) {
    for (const run of qualityRuns) {
      if (params.profile.requireAudioResponse !== true && isSilentAudioDeclared(run.runtime)) continue;
      if (run.runtime.hostAudioVerified === false && run.runtime.hostAudioDiscrepancy) {
        assertions.push({
          id: "host_audio_matches_report",
          viewportId: run.viewport,
          name: "Reported audible cues match the host audio measurement",
          mandatory: true,
          passed: false,
          message: run.runtime.hostAudioDiscrepancy,
        });
      }
    }
  }
  for (const run of qualityRuns) {
    for (const diagnostic of run.runtime.vehicleWheelDiagnostics ?? []) {
      assertions.push({
        id: diagnostic.code, viewportId: run.viewport, name: "Vehicle wheel articulation and rolling",
        mandatory: false, passed: false, message: diagnostic.message,
      });
    }
    const failure = run.runtime.replayFailure;
    if (failure) assertions.push({
      id: "quality_action_replayed", viewportId: run.viewport, name: failure.action,
      mandatory: true, passed: false, message: failure.error,
    });
  }
  const gameplayFailures = assertions.filter(a => a.mandatory && !a.passed);
  const interrupted = new Set(gameplayFailures.filter(a => a.id === "playtest_navigation").map(a => a.viewportId));
  for (const run of qualityRuns) {
    const uiAudit = run.uiLayoutAudit ?? run.runtime.uiLayoutAudit;
    if (uiAudit?.dimensions && params.environments.some(env => env.viewportId === run.viewport)) {
      uiLayoutAudit.push({
        viewportId: run.viewport,
        ...(uiAudit.tick !== undefined ? { tick: uiAudit.tick } : {}),
        ...(uiAudit.phase ? { phase: uiAudit.phase } : {}),
        ...(uiAudit.safeRectCss ? { safeRectCss: uiAudit.safeRectCss } : {}),
        ...(uiAudit.safeAreaSource ? { safeAreaSource: uiAudit.safeAreaSource } : {}),
        dimensions: uiAudit.dimensions,
      });
    }
    const blockingFindings = (uiAudit?.findings ?? []).filter((f) => f.severity === "blocking");
    const uiFailed = Boolean(uiAudit?.probeDetected && (uiAudit.passed === false || blockingFindings.length > 0));
    if (uiFailed && !assertions.some((a) => a.id === "ui_layout_audit" && a.viewportId === run.viewport)) {
      const topHints = rankAndCapUiLayoutFixHints(
        (uiAudit?.fixHints ?? blockingFindings).filter(hint => hint.severity === "blocking"), 3,
      );
      const message = topHints.length > 0
        ? topHints
            .map((h) => `[${h.code}] ${h.target}${h.blocker ? `<-${h.blocker}` : ""}: ${h.hint}`)
            .join("; ")
        : "UI layout or pure-canvas credibility audit failed";
      assertions.push({
        id: "ui_layout_audit",
        viewportId: run.viewport,
        name: "Dual-viewport UI layout, touch ergonomics, safe area, and pure canvas credibility",
        mandatory: true,
        passed: false,
        message,
        ...(uiAudit?.tick !== undefined ? { tick: uiAudit.tick } : {}),
      });
    }
  }
  const anyMandatoryFailed = assertions.some((a) => a.mandatory && !a.passed);
  const missingEvidenceFrames =
    params.contactSheetPaths.length < Math.max(1, params.profile.viewports.length);

  const verificationLevel: PlaytestEvidence["verificationLevel"] =
    hasErrors || anyMandatoryFailed || missingEvidenceFrames
      ? "failed"
      : hookDetected
        ? "gameplay_verified"
        : "boot_smoke_only";

  const provisionalPromotable =
    verificationLevel === "gameplay_verified" ||
    (verificationLevel === "boot_smoke_only" && smokeAuthorized);

  const storedAssertions = assertions.map(({ response: _diagnostic, ...a }: AssertionResult & { response?: ReplayResponse }) => ({
    ...a,
    ...(a.screenshotPath
      ? { screenshotPath: formatStoredEvidencePath(a.screenshotPath, params.evidenceBaseDir) }
      : {}),
  }));
  const storedContactSheets = params.contactSheetPaths.map((p) =>
    formatStoredEvidencePath(p, params.evidenceBaseDir),
  );
  const storedTracePath = formatStoredEvidencePath(params.tracePath, params.evidenceBaseDir);

  const explicitVisualGateMode = params.profile.visualGateMode;
  const visualGateMode: VisualGateMode = explicitVisualGateMode ?? "legacy-proxy";
  const isVisualReviewV2 = visualGateMode === "visual-review-v2";

  const qualityAssessment = assessViewportQuality(params.artifactDigestHex, params.suiteVersion, params.profile,
    params.environments, qualityRuns, {
      complete: hookDetected && !hasErrors && !missingEvidenceFrames,
      failed: new Set(gameplayFailures.map(a => a.viewportId)),
      interrupted,
    });
  const measuredVisual = assessVisualCraft(
    params.profile,
    qualityAssessment,
    qualityRuns,
    params.visualReviewEvidence ? { visualReviewEvidence: params.visualReviewEvidence } : undefined,
  );
  const detectedSceneAudits = qualityRuns.flatMap((run) =>
    run.runtime.sceneAudit?.probeDetected && run.runtime.sceneAudit.viewportId === run.viewport ? [run.runtime.sceneAudit] : [],
  );
  const sceneAuditSummary = detectedSceneAudits.length > 0
    ? summarizeSceneAudits(
        detectedSceneAudits,
        params.profile.lookPreset,
        params.profile.sceneAuditPolicy,
        sceneAuditCameraContextForProfile(params.profile),
        isVisualReviewV2 ? { mode: "visual-review-v2" } : undefined,
      )
    : undefined;
  let visualAssessment = params.visualAssessment ?? measuredVisual;
  if (params.visualAssessment && measuredVisual && !isVisualReviewV2) {
    const canonicalFrames = (assessment: VisualAssessment) =>
      canonicalJson(JSON.parse(JSON.stringify(assessment.viewportEvidence ?? [])));
    if (canonicalFrames(params.visualAssessment) !== canonicalFrames(measuredVisual)) {
      visualAssessment = {
        ...params.visualAssessment,
        verdict: "rejected",
        blockingIssues: [...params.visualAssessment.blockingIssues, "Visual assessment does not match host-captured screenshots and telemetry"],
      };
    }
  }
  const hasVisualReviewFrames = Boolean(
    params.visualReviewEvidence?.frames.length ||
      visualAssessment?.viewportEvidence?.some((vp) => Boolean(vp.playing || vp.action)) ||
      storedContactSheets.length > 0,
  );
  const effectiveVisualDeliveryStatusV2: VisualReviewStatus =
    params.visualAssessment?.visualDeliveryStatus === "visual_needs_refinement"
      ? "visual_needs_refinement"
      : hasVisualReviewFrames
        ? "pending_visual_review"
        : "not_captured";
  if (isVisualReviewV2 && effectiveVisualDeliveryStatusV2 === "pending_visual_review") {
    qualityAssessment.rejectionReasons.push(pendingVisualReviewReason);
  }
  if (isVisualReviewV2 && visualAssessment) {
    // Under visual-review-v2, never allow a legacy proxy "ship" verdict or proxy scores
    // to masquerade as formal visual delivery.
    visualAssessment = {
      ...visualAssessment,
      rubricVersion: "visual-review-v2",
      visualGateMode: "visual-review-v2",
      visualDeliveryStatus: effectiveVisualDeliveryStatusV2,
      verdict: visualAssessment.blockingIssues.length > 0 ? "fix_first" : "needs_polish",
      score0to100: 0,
      subscores: {
        heroSilhouette: 0,
        worldComposition: 0,
        lightingMaterials: 0,
        artCohesion: 0,
        motionEffects: 0,
        gameplayReadability: 0,
      },
      ...(params.visualReviewEvidence ? { visualReviewEvidence: params.visualReviewEvidence } : {}),
    };
  }
  const hardQualityChecksOkV2 =
    !qualityAssessment.checks.some((check) => check.required && !check.passed) &&
    sceneAuditSummary?.passed !== false;
  const preGatePlayableV2 = provisionalPromotable && hardQualityChecksOkV2;
  const effectiveUiCraft = params.uiCraft ?? visualAssessment?.uiCraft ?? assessUiCraftEvidence(params.profile, params.artifactDigestHex, qualityRuns);
  const gestureProbeEvidence = params.gestureProbeEvidence ?? qualityRuns.flatMap((run) => run.gestureProbeEvidence ? [run.gestureProbeEvidence] : []);
  const candidateEvidence: PlaytestEvidence = {
    evidenceId: params.evidenceId,
    ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
    qualityAssessment,
    ...(visualAssessment ? { visualAssessment } : {}),
    ...(sceneAuditSummary ? { sceneAudit: sceneAuditSummary } : {}),
    ...(uiLayoutAudit.length ? { uiLayoutAudit } : {}),
    ...(effectiveUiCraft ? { uiCraft: effectiveUiCraft } : {}),
    ...(params.profile.mobileControlProfile ? { mobileControlProfile: params.profile.mobileControlProfile } : {}),
    ...(gestureProbeEvidence.length ? { gestureProbeEvidence: [...gestureProbeEvidence].slice(0, 24) } : {}),
    ...(params.profile.terminalPlaytest ? { terminalPlaytest: params.profile.terminalPlaytest } : {}),
    ...(params.terminalEvidence?.length ? { terminalEvidence: [...params.terminalEvidence].slice(0, 12) } : {}),
    ...(params.wheelRotationEvidence?.length ? { wheelRotationEvidence: [...params.wheelRotationEvidence].slice(0, 6) } : {}),
    ...(params.gpuCapabilityProbe ? { gpuCapabilityProbe: params.gpuCapabilityProbe } : {}),
    ...(isVisualReviewV2
      ? {
          visualGateMode: "visual-review-v2" as const,
          playabilityStatus: (preGatePlayableV2 ? "verified" : "failed") as PlayabilityStatus,
          visualDeliveryStatus: effectiveVisualDeliveryStatusV2,
          ...(params.visualReviewManifests?.length ? { visualReviewManifests: params.visualReviewManifests } : {}),
          ...(params.visualReviewEvidence ? { visualReviewEvidence: params.visualReviewEvidence } : {}),
        }
      : explicitVisualGateMode === "legacy-proxy"
        ? {
            visualGateMode: "legacy-proxy" as const,
            playabilityStatus: (provisionalPromotable ? "verified" : "failed") as PlayabilityStatus,
            visualDeliveryStatus: (visualAssessment ? "legacy_proxy_only" : "not_captured") as VisualReviewStatus,
          }
        : {}),
    artifactDigestHex: params.artifactDigestHex,
    testSuiteVersion: params.suiteVersion,
    seed: params.seed,
    startSceneId: params.startSceneId,
    gameplayMode: params.profile.gameplayMode ?? "action",
    hookDetected,
    smokePromotionAuthorized: smokeAuthorized,
    verificationLevel,
    verificationTrack: "full_gate",
    needsFullShipCheck: verificationLevel !== "gameplay_verified",
    promotable: provisionalPromotable,
    environments: params.environments,
    assertions: storedAssertions,
    contactSheetPaths: storedContactSheets,
    tracePath: storedTracePath,
    consoleErrors: params.consoleErrors,
    waivedConsoleErrors: params.waivedConsoleErrors,
    pageErrors: params.pageErrors,
    durationMs: Math.max(0, params.durationMs),
    createdAt: new Date().toISOString(),
  };

  const gate = evaluatePromotionGate(candidateEvidence, params.profile, {
    artifactDigestHex: params.artifactDigestHex,
    testSuiteVersion: params.suiteVersion,
    seed: params.seed,
    startSceneId: params.startSceneId,
  });

  const { visualAssessment: rawVisualAssessment, ...baseCandidate } = candidateEvidence;
  const boundVisualAssessment =
    rawVisualAssessment && rawVisualAssessment.artifactDigestHex === params.artifactDigestHex
      ? rawVisualAssessment
      : undefined;
  const finalPlayabilityStatus: PlayabilityStatus | undefined = isVisualReviewV2
    ? gate.promotable && preGatePlayableV2
      ? "verified"
      : "failed"
    : explicitVisualGateMode === "legacy-proxy"
      ? gate.promotable
        ? "verified"
        : "failed"
      : undefined;

  const finalVerificationLevel: PlaytestEvidence["verificationLevel"] =
    gate.promotable ? candidateEvidence.verificationLevel : "failed";

  const sealed = PlaytestEvidenceSchema.parse({
    ...baseCandidate,
    ...(boundVisualAssessment ? { visualAssessment: boundVisualAssessment } : {}),
    ...(finalPlayabilityStatus ? { playabilityStatus: finalPlayabilityStatus } : {}),
    promotable: gate.promotable,
    verificationLevel: finalVerificationLevel,
    verificationTrack: "full_gate",
    needsFullShipCheck: !(gate.promotable && finalVerificationLevel === "gameplay_verified"),
  });
  // Optional replay observations do not enter the assertions used for signing.
  const probe = params.profile.experienceProbe;
  if (!probe) return sealed;
  const behaviorSummaries: BehaviorSummary[] = [];
  for (const viewport of params.profile.viewports) {
    const action = params.assertions.find(a => a.viewportId === viewport.id && a.id === "representative_action_replayed");
    const observation = (action as (AssertionResult & { response?: ReplayResponse }) | undefined)?.response;
    if (!observation || observation.seed !== params.seed || observation.sceneId !== params.startSceneId) continue;
    const sequence = viewport.id === "mobile-landscape" ? probe[viewport.id] ?? probe.mobile : probe[viewport.id];
    behaviorSummaries.push({
      ...observation,
      artifactDigestHex: params.artifactDigestHex,
      inputDigest: sha256Hex(canonicalJson({ sequence, settleMs: probe.settleMs ?? 100 })),
      viewport: { id: viewport.id, width: viewport.width, height: viewport.height },
    });
  }
  const result = behaviorSummaries.length ? { ...sealed, behaviorSummaries } : sealed;
  return result;
}

export type ReplayResponse = Omit<BehaviorSummary, "artifactDigestHex" | "viewport" | "inputDigest">;

/** Shared in-page scripts usable identically in Playwright `page.evaluate` & Electron `executeJavaScript`. */
/** Observe actual ContactBus transitions, not game-reported counter deltas.
 * A takeoff can satisfy exactly one later landing on the same bus and subject. */
export const IN_PAGE_INSTALL_CONTACT_OBSERVER = `(() => {
  if (typeof window.__pmContactEvidence === "function") return;
  const buses = new WeakMap();
  let accepted = 0, unmatched = 0, observed = 0;
  Object.defineProperty(window, "__pmContactEvent", {value: (bus, event) => {
    if (!bus || typeof bus !== "object") return;
    const state = buses.get(bus) ?? { airborne: new Map(), accepted: 0, unmatched: 0, observed: 0 };
    if (!event) {
      accepted -= state.accepted;
      unmatched -= state.unmatched;
      observed -= state.observed;
      buses.delete(bus);
      return;
    }
    if (!Number.isSafeInteger(event.tick) || event.tick < 0) return;
    const id = typeof event.objectId === "string" ? event.objectId.slice(0,120) : "";
    const { airborne } = state;
    buses.set(bus, state);
    if (event.kind === "air_takeoff") {
      if (airborne.size < 256) airborne.set(id, event.tick);
    } else if (event.kind === "land") {
      observed++;
      state.observed++;
      if (airborne.has(id) && airborne.get(id) < event.tick) {
        accepted++;
        state.accepted++;
      } else {
        unmatched++;
        state.unmatched++;
      }
      airborne.delete(id);
    } else if (event.kind === "ground_carve") {
      observed++;
      state.observed++;
      if (!airborne.has(id) && event.speed > 0 && event.intensity > 0) {
        accepted++;
        state.accepted++;
      }
    }
  }});
  Object.defineProperty(window, "__pmContactEvidence", {value: () => ({accepted, unmatched, observed})});
})()`;

/** Only accepted input on the observed 2D canvas can supply its action cadence.
 * Never use the optional page-wide rAF diagnostic as a substitute for rendering. */
export function applyCanvasActionCadence(
  env: RuntimeEnvironmentInfo, probe: GameplayCanvasProbe | null, verified: boolean,
) {
  if (env.gameplayCanvasBackend !== "canvas2d") return;
  delete env.actionFrameCadence;
  if (!verified || probe?.backend !== "canvas2d") return;
  const cadence = summarizeActionIntervals(probe.canvasActionIntervals);
  if (cadence) env.actionFrameCadence = cadence;
}

export const IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN = `(() => {
  const report = console.error.bind(console);
  ${IN_PAGE_INSTALL_CONTACT_OBSERVER};
  const contexts = new WeakMap();
  const drawn = new WeakSet();
  const unusedHidden = new WeakSet();
  const visibleDraws = new WeakSet();
  const drawSequence = new WeakMap();
  const pendingCaptures = new WeakMap();
  const clearedSurfaces = new WeakMap();
  let nextSurfaceId = 0;
  const captureIdentity = () => {
    const s = window.__PRESSMAKE__?.getSnapshot?.();
    return s && { phase: s.phase, seed: s.seed, sceneId: s.sceneId, tick: s.tick };
  };
  const sameIdentity = (a, b) => Boolean(a && b &&
    a.tick === b.tick && a.phase === b.phase && a.seed === b.seed && a.sceneId === b.sceneId);
  const nativeRequestFrame = window.requestAnimationFrame.bind(window);
  const nativeCancelFrame = window.cancelAnimationFrame.bind(window);
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  const nativeToDataURL = HTMLCanvasElement.prototype.toDataURL;
  const nativeApply = Reflect.apply;
  const framebuffers = new WeakMap();
  const adapters = new WeakMap();
  const configured = new WeakMap();
  const contextCreatedAt = new WeakMap();
  const firstDrawMs = new WeakMap();
  const deviceLostCounts = new WeakMap();
  const frameStats = new WeakMap();
  // Count every submitted scene frame for the audit. Only time consecutive
  // frames in a Host-delimited, capture-free stretch of real gameplay.
  let actionTiming;
  // First-control replays run on their own page. Reuse the actual draw hooks,
  // without enabling readback in the normal gate or the timing pass.
  const meterStamps = new WeakMap();
  const meterDraw = (context, source) => {
    const meter = window.__pmFirstControl;
    if (!meter) return;
    const stamp = document.timeline?.currentTime ?? performance.now();
    if (meterStamps.get(context) === stamp) return;
    try {
      const entry = resolveSceneProbe();
      const canvas = context.canvas;
      if (!canvas || canvas !== selectGameplayCanvas()) return;
      const bound = entry?.renderer?.domElement === canvas && entry.scene && entry.camera &&
        (source === "webgpu-submit" || entry.renderer.getContext?.() === context);
      // A rejected warmup can share a document frame with the first real draw.
      if (meter.draw(canvas, Boolean(bound))) meterStamps.set(context, stamp);
    } catch { /* Optional diagnostics must not interrupt a draw. */ }
  };
  const recordFrame = (context, source, now = performance.now()) => {
    const stamp = document.timeline?.currentTime ?? now;
    let stats = frameStats.get(context);
    if (!stats) {
      stats = { source, firstSceneFrameMs: Number(now.toFixed(2)), frameCount: 0, intervals: [] };
      frameStats.set(context, stats);
    }
    if (stats.stamp === stamp) return false;
    if (actionTiming?.context === context && actionTiming.running && !actionTiming.invalid &&
        (source === "canvas2d" || stats.frameCount >= 5)) {
      if (actionTiming.last !== undefined) {
        stats.intervals.push(now - actionTiming.last);
        if (stats.intervals.length > 600) stats.intervals.shift();
      }
      actionTiming.last = now;
    }
    stats.stamp = stamp;
    stats.frameCount++;
    return true;
  };
  const readTiming = context => {
    const stats = frameStats.get(context);
    if (!stats || stats.source === "canvas2d") return undefined;
    const { source, firstSceneFrameMs, frameCount } = stats;
    // Hidden/throttled windows are incomplete evidence on every backend.
    // Preserve draw counts but do not publish a misleading steady percentile.
    const ms = actionTiming?.context === context && actionTiming.invalid
      ? [] : stats.intervals.slice().sort((a,b) => a-b);
    const percentile = p => Number(ms[Math.ceil(p*ms.length)-1].toFixed(2));
    return { source, firstSceneFrameMs, frameCount, steadyIntervals: ms.length,
      over50ms: ms.filter(m => m > 50).length,
      ...(ms.length >= 10 ? { steadyP50Ms: percentile(.5), steadyP95Ms: percentile(.95), steadyP99Ms: percentile(.99) } : {}) };
  };
  const readRuntimeGpuProbe = () => {
    try {
      const fromHook = window.__PRESSMAKE__?.getGpuCapabilityProbe?.();
      if (fromHook && typeof fromHook === "object") return fromHook;
    } catch {}
    try {
      const globalProbe = window.__PRESSMAKE_GPU_CAPABILITY_PROBE__;
      if (globalProbe && typeof globalProbe === "object") return globalProbe;
    } catch {}
    return null;
  };
  const wrap = (proto, key, observe) => {
    const original = proto?.[key];
    if (typeof original !== "function") return;
    Object.defineProperty(proto, key, {
      configurable: true, writable: true,
      value: function (...args) {
        const result = Reflect.apply(original, this, args);
        observe(this, args, result);
        return result;
      },
    });
  };
  wrap(HTMLCanvasElement.prototype, "getContext", (canvas, [kind], gl) => {
    const backend = kind === "2d" ? "canvas2d" : kind === "experimental-webgl" ? "webgl" : kind;
    if (gl && ["canvas2d", "webgl", "webgl2", "webgpu"].includes(backend)) {
      contexts.set(canvas, { backend, context: gl });
      if (!contextCreatedAt.has(gl)) contextCreatedAt.set(gl, performance.now());
      if ((backend === "webgl" || backend === "webgl2") && !deviceLostCounts.has(canvas)) {
        deviceLostCounts.set(canvas, 0);
        try {
          if (canvas.getClientRects?.().length === 0) unusedHidden.add(gl);
          canvas.addEventListener("webglcontextlost", () => {
            deviceLostCounts.set(canvas, (deviceLostCounts.get(canvas) ?? 0) + 1);
          }, false);
        } catch {}
      }
    }
  });
  // Arm at most one native rAF per painted frame on the input canvas. An idle
  // timer, a menu-only paint or drawing a separate texture cannot supply samples.
  for (const method of ["fillRect", "strokeRect", "drawImage", "fill", "stroke", "fillText", "strokeText", "putImageData"]) {
    wrap(window.CanvasRenderingContext2D?.prototype, method, (ctx, args) => {
      const pending = pendingCaptures.get(ctx);
      const timing = actionTiming;
      const needTiming = timing?.running && timing.context === ctx && timing.frame === undefined && !timing.invalid;
      if (drawn.has(ctx) && !needTiming && (!pending || pending.observed) &&
          (!window.__pmFirstControl || meterStamps.get(ctx) === document.timeline?.currentTime)) return;
      if ((method === "fillRect" && (!args[2] || !args[3])) ||
          (method === "strokeRect" && !args[2] && !args[3])) return;
      if (ctx.globalCompositeOperation === "source-over" && method !== "putImageData") {
        if (ctx.globalAlpha === 0) return;
        // Ignore culled sprites without penalizing transformed draws, filters
        // or shadows that can reach the surface outside their source bounds.
        if ((method === "fillRect" || method === "drawImage") && !ctx.shadowBlur &&
            !ctx.shadowOffsetX && !ctx.shadowOffsetY && (!ctx.filter || ctx.filter === "none")) {
          const t = ctx.getTransform?.();
          if (t && !t.b && !t.c && (method === "fillRect" || args.length >= 5)) {
            const i = args.length - 4;
            const x = t.a * args[i] + t.e, y = t.d * args[i + 1] + t.f;
            const right = x + t.a * args[i + 2], bottom = y + t.d * args[i + 3];
            if (Math.max(x, right) <= 0 || Math.max(y, bottom) <= 0 ||
                Math.min(x, right) >= ctx.canvas.width || Math.min(y, bottom) >= ctx.canvas.height) return;
          }
        }
      }
      drawn.add(ctx);
      meterDraw(ctx, "canvas2d");
      if (pending && !pending.observed) {
        pending.observed = true;
        try { pending.identity = captureIdentity(); } catch {}
      }
      if (!needTiming) return;
      timing.frame = nativeRequestFrame(stamp => {
        timing.frame = undefined;
        if (!timing.running) return;
        const current = window.__pmSamples?.at(-1);
        if (document.visibilityState === "hidden" || !ctx.canvas.isConnected || ctx.isContextLost?.() ||
            (current && (current.seed !== timing.seed || current.sceneId !== timing.sceneId))) {
          timing.invalid = true;
          return;
        }
        recordFrame(ctx, "canvas2d", stamp);
      });
    });
  }
  document.addEventListener?.("visibilitychange", () => {
    if (actionTiming?.running && document.visibilityState === "hidden") actionTiming.invalid = true;
  });
  for (const proto of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
    for (const method of ["clear", "clearBufferfv", "clearBufferiv", "clearBufferuiv", "clearBufferfi", "blitFramebuffer"]) {
      wrap(proto, method, (gl, args) => {
        unusedHidden.delete(gl);
        // Only a color clear on the display buffer after a fresh draw can erase
        // the sampled scene. A later draw advances the sequence, a blit replaces it.
        const pending = pendingCaptures.get(gl);
        if (!pending?.observed || framebuffers.get(gl)) return;
        if (method === "blitFramebuffer") {
          if (args[8] & gl.COLOR_BUFFER_BIT) pending.clearedDraw = undefined;
        } else if (method === "clear" ? args[0] & gl.COLOR_BUFFER_BIT : args[0] === gl.COLOR) {
          pending.clearedDraw = drawSequence.get(gl);
        }
      });
    }
    wrap(proto, "getShaderParameter", (gl, [shader, status], value) => {
      if (status === gl.COMPILE_STATUS && value === false) {
        try { report("[Shader compile error] " + gl.getShaderInfoLog(shader)); } catch {}
      }
    });
    wrap(proto, "bindFramebuffer", (gl, [target, framebuffer]) => {
      if (target !== gl.READ_FRAMEBUFFER) framebuffers.set(gl, framebuffer);
    });
    for (const method of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "drawRangeElements"]) {
      wrap(proto, method, (gl, args) => {
        const count = args[method === "drawRangeElements" ? 3 : method.startsWith("drawArrays") ? 2 : 1];
        if (count <= 0 || (method.endsWith("Instanced") && args.at(-1) <= 0)) return;
        drawn.add(gl);
        if (!firstDrawMs.has(gl)) {
          const started = contextCreatedAt.get(gl) ?? performance.now();
          firstDrawMs.set(gl, Math.max(0, Number((performance.now() - started).toFixed(2))));
        }
        if (!framebuffers.get(gl)) {
          visibleDraws.add(gl);
          meterDraw(gl, "webgl-default-draw");
          recordFrame(gl, "webgl-default-draw");
          drawSequence.set(gl, (drawSequence.get(gl) ?? 0) + 1);
          const pending = pendingCaptures.get(gl);
          if (pending && !pending.observed) {
            // Bind identity while the first fresh default-buffer draw is executed, not merely
            // later during rAF; a game could otherwise advance its tick after painting.
            pending.observed = true;
            try { pending.identity = captureIdentity(); } catch {}
          }
        }
      });
    }
  }
  wrap(window.GPUAdapter?.prototype, "requestDevice", (adapter, _, device) => {
    void device.then(value => {
      adapters.set(value, adapter.info);
      value?.addEventListener?.("uncapturederror", event =>
        report("[WebGPU uncapturederror] " + String(event.error?.message ?? event.error).slice(0, 1500)));
      void value?.lost?.then(info => {
        if (info && info.reason !== "destroyed") report("[WebGPU device lost] " + info.message);
        deviceLostCounts.set(value, (deviceLostCounts.get(value) ?? 0) + 1);
      }, () => {});
    }, () => {});
  });
  // Texture acquisition alone is not evidence. Follow the exact canvas
  // attachment (including MSAA resolve) to a non-empty submitted render pass.
  const textures = new WeakMap(), views = new WeakMap(), passes = new WeakMap();
  const encoders = new WeakMap(), commands = new WeakMap(), rendering = new WeakMap();
  const resetGpu = context => {
    configured.delete(context);
    drawn.delete(context);
    visibleDraws.delete(context);
    frameStats.delete(context);
    rendering.delete(context);
    drawSequence.delete(context);
    firstDrawMs.delete(context);
  };
  wrap(window.GPUCanvasContext?.prototype, "configure", (context, [config]) => {
    resetGpu(context);
    configured.set(context, config.device);
  });
  wrap(window.GPUCanvasContext?.prototype, "unconfigure", resetGpu);
  wrap(window.GPUCanvasContext?.prototype, "getCurrentTexture", (context, _, texture) => {
    textures.set(texture, context);
  });
  wrap(window.GPUTexture?.prototype, "createView", (texture, _, view) => {
    const context = textures.get(texture);
    if (context) views.set(view, context);
  });
  wrap(window.GPUCommandEncoder?.prototype, "beginRenderPass", (encoder, [descriptor], pass) => {
    for (const attachment of descriptor.colorAttachments ?? []) {
      const context = views.get(attachment?.resolveTarget ?? attachment?.view);
      if (context) passes.set(pass, { context, encoder });
    }
  });
  for (const method of ["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"]) {
    wrap(window.GPURenderPassEncoder?.prototype, method, (pass, args) => {
      const info = passes.get(pass);
      if (!info || args[0] === 0 || (!method.endsWith("Indirect") && args[1] === 0)) return;
      encoders.set(info.encoder, info.context);
    });
  }
  wrap(window.GPUCommandEncoder?.prototype, "finish", (encoder, _, buffer) => {
    const context = encoders.get(encoder);
    if (context) commands.set(buffer, context);
  });
  Object.defineProperty(window, "__pmWebGpuSubmissionCount", {
    value: context => configured.has(context) ? drawSequence.get(context) ?? 0 : 0,
  });
  Object.defineProperty(window, "__pmBeginSceneRender", {
    value: (renderer, scene, camera) => {
      const entry = resolveSceneProbe();
      const context = contexts.get(renderer.domElement)?.context;
      if (!context || !configured.has(context) || !camera || entry?.renderer !== renderer ||
          entry.scene !== scene || entry.camera !== camera) return;
      const pending = pendingCaptures.get(context);
      const frame = { renderer, scene, camera, pending };
      if (pending) {
        try { frame.identity = captureIdentity(); } catch {}
      }
      rendering.set(context, frame);
      return () => { if (rendering.get(context) === frame) rendering.delete(context); };
    },
  });
  wrap(window.GPUQueue?.prototype, "submit", (queue, [buffers]) => {
    for (const buffer of buffers) {
      const context = commands.get(buffer);
      commands.delete(buffer);
      if (!context || configured.get(context)?.queue !== queue) continue;
      const frame = rendering.get(context);
      if (!frame || !recordFrame(context, "webgpu-submit")) continue;
      meterDraw(context, "webgpu-submit");
      if (!firstDrawMs.has(context)) firstDrawMs.set(context, performance.now() - (contextCreatedAt.get(context) ?? 0));
      const count = (drawSequence.get(context) ?? 0) + 1;
      drawSequence.set(context, count);
      if (count < 2) continue;
      drawn.add(context);
      visibleDraws.add(context);
      const pending = pendingCaptures.get(context);
      if (pending && pending === frame.pending && !pending.observed) {
        pending.observed = true;
        pending.identity = frame.identity;
        pending.frame = frame;
        pending.capture();
      }
    }
  });

  const selectGameplayCanvas = () => {
    let largest;
    let area = 0;
    for (const canvas of document.querySelectorAll("canvas")) {
      if (canvas.width < 2 || canvas.height < 2 ||
          (canvas.checkVisibility && !canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) continue;
      const rect = canvas.getBoundingClientRect();
      const visibleArea = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0)) *
        Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
      if (visibleArea > area) { area = visibleArea; largest = canvas; }
    }
    return largest;
  };
  window.addEventListener?.("webglcontextlost", event => {
    // A capability check can create and discard a hidden, unused context.
    // Keep the per-canvas loss counter even then. Always report visible or
    // used surfaces, including offscreen passes, and fail closed on unknowns.
    try {
      const target = event.target;
      const gl = contexts.get(target)?.context;
      if (unusedHidden.has(gl) && !drawn.has(gl) && target.getClientRects().length === 0) {
        const primary = selectGameplayCanvas();
        if (primary && primary !== target && drawn.has(contexts.get(primary)?.context)) return;
      }
    } catch {}
    report("[WebGL context lost] " + (event.statusMessage || "webglcontextlost"));
  }, true);
  Object.defineProperty(window, "__pmBeginActionTiming", { value: ({ seed, sceneId, tick }) => {
    const context = contexts.get(selectGameplayCanvas())?.context;
    if (context && !actionTiming) actionTiming = { context, running: true, seed, sceneId, tick, invalid: document.visibilityState === "hidden" };
  } });
  Object.defineProperty(window, "__pmPauseActionTiming", { value: () => {
    if (!actionTiming) return;
    actionTiming.running = false;
    if (actionTiming.frame !== undefined) {
      nativeCancelFrame(actionTiming.frame);
      actionTiming.frame = undefined;
    }
  } });
  Object.defineProperty(window, "__pmFinishActionTiming", { value: () => {
    // A short input can otherwise leave fewer than 100 intervals, making
    // nearest-rank P99 identical to the maximum. Continue on the same canvas
    // after the action screenshot, with a fresh timestamp and a bounded wait.
    const windowStats = actionTiming && frameStats.get(actionTiming.context);
    // Canvas2D uses action cadence, which has a ten-interval minimum. GPU
    // draw timing keeps the longer P99 sampling window.
    const target = windowStats?.source === "canvas2d" ? 10 : 100;
    if (!windowStats?.intervals.length || windowStats.intervals.length >= target || actionTiming.running || actionTiming.invalid) return;
    const start = captureIdentity();
    if (start?.phase !== "playing" || start.seed !== actionTiming.seed || start.sceneId !== actionTiming.sceneId ||
        start.tick <= actionTiming.tick || contexts.get(selectGameplayCanvas())?.context !== actionTiming.context) return;
    actionTiming.last = undefined;
    actionTiming.running = true;
    return new Promise(resolve => {
      let frame;
      const finish = () => {
        window.__pmPauseActionTiming();
        nativeCancelFrame(frame);
        nativeClearTimeout(deadline);
        resolve();
      };
      const deadline = nativeSetTimeout(finish, 1800);
      const check = () => {
        const current = window.__pmSamples?.at(-1);
        if (!actionTiming.running || actionTiming.invalid || windowStats.intervals.length >= target || frameStats.get(actionTiming.context) !== windowStats ||
            (current && (current.phase !== "playing" || current.seed !== start.seed || current.sceneId !== start.sceneId))) {
          return finish();
        }
        frame = nativeRequestFrame(check);
      };
      frame = nativeRequestFrame(check);
    });
  } });
  let capturedCanvas;
  let capturedProbe;
  const resolveSceneProbe = () => {
    try {
      const raw = window.__PRESSMAKE_SCENE_PROBE__;
      return typeof raw === "function" ? raw() : raw?.scene ? raw : raw?.active;
    } catch { return null; }
  };
  // Compare material slots only on the same live mesh. Replacing a model
  // creates fresh baselines, changing emissive intensity keeps identity.
  const identities = new WeakMap();
  Object.defineProperty(window, "__pmCompareMaterialSlots", { value: (node, materials) => {
    const first = identities.get(node);
    if (!first) return undefined;
    return first.length === materials.length && first.every((m, i) => m === materials[i]);
  }});
  const rememberMaterialSlots = entry => {
    try {
      entry.getHeroObject?.()?.traverseVisible?.(node => {
        if (node.isMesh && !identities.has(node)) {
          identities.set(node, Array.isArray(node.material) ? node.material.slice() : [node.material]);
        }
      });
    } catch { /* Optional instrumentation must not interrupt a capture. */ }
  };
  const markGameplayCanvas = () => {
    capturedCanvas = selectGameplayCanvas();
    const entry = resolveSceneProbe();
    capturedProbe = entry ? { renderer: entry.renderer, scene: entry.scene, camera: entry.camera } : undefined;
    const rect = capturedCanvas?.getBoundingClientRect();
    return rect && { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  };
  const getGameplayAuditContext = entry => {
    const canvas = selectGameplayCanvas();
    const { renderer, scene, camera } = entry;
    if (!canvas || canvas !== capturedCanvas || renderer?.domElement !== canvas) return null;
    if (!capturedProbe || renderer !== capturedProbe.renderer ||
        scene !== capturedProbe.scene || camera !== capturedProbe.camera) return null;
    const active = contexts.get(canvas);
    if (active?.backend === "webgpu") {
      const context = active.context;
      const pending = pendingCaptures.get(context);
      const frame = pending?.frame;
      if (!frame || rendering.get(context) !== frame || frame.scene !== scene || frame.camera !== camera ||
          frame.renderer !== renderer || !visibleDraws.has(context) || context.canvas !== canvas ||
          !configured.has(context) || deviceLostCounts.get(configured.get(context))) return null;
      return context;
    }
    if (!active || !["webgl2", "webgl"].includes(active.backend)) return null;
    const { context } = active;
    if (context.canvas !== canvas || !visibleDraws.has(context) || context.isContextLost() ||
        renderer.getContext?.() !== context) return null;
    return context;
  };
  Object.defineProperty(window, "__pmMarkGameplayCanvas", { value: markGameplayCanvas });
  Object.defineProperty(window, "__pmGetGameplayAuditContext", { value: getGameplayAuditContext });
  // The Phaser frame has no Three scene probe. Sample only a fresh draw on
  // the canvas bound to the actual input, while its simulation tick is stable.
  Object.defineProperty(window, "__pmCaptureActionCanvas", {
    value: () => new Promise(resolve => {
      const canvas = selectGameplayCanvas();
      const active = contexts.get(canvas);
      if (!active || !["webgl", "webgl2", "canvas2d"].includes(active.backend) ||
          actionTiming?.context !== active.context || actionTiming.running || actionTiming.invalid ||
          pendingCaptures.has(active.context)) return resolve(null);
      const pending = { observed: false, identity: null };
      pendingCaptures.set(active.context, pending);
      const finish = result => {
        pendingCaptures.delete(active.context);
        nativeClearTimeout(deadline);
        resolve(result);
      };
      const deadline = nativeSetTimeout(() => { nativeCancelFrame(frame); finish(null); }, 250);
      const observe = () => {
        try {
          if (actionTiming.running || actionTiming.invalid || canvas !== selectGameplayCanvas() ||
              active.context.isContextLost?.()) return finish(null);
          // Display refresh can outpace the game. Wait within the original
          // deadline for the first actual paint, never reuse a previous tick.
          if (!pending.observed) { frame = nativeRequestFrame(observe); return; }
          const identity = captureIdentity();
          if (!sameIdentity(identity, pending.identity) || identity.phase !== "playing" ||
              identity.tick <= actionTiming.tick || identity.seed !== actionTiming.seed ||
              identity.sceneId !== actionTiming.sceneId) return finish(null);
          const png = nativeApply(nativeToDataURL, canvas, ["image/png"]);
          finish(sameIdentity(identity, captureIdentity()) ? { ...identity, png, timestampMs: performance.now() } : null);
        } catch { finish(null); }
      };
      let frame = nativeRequestFrame(observe);
    }),
  });
  Object.defineProperty(window, "__pmCaptureGameplayAuditFrame", {
    value: (runAudit) => new Promise(resolve => {
      const active = contexts.get(selectGameplayCanvas());
      if (!active || !["webgl", "webgl2", "webgpu"].includes(active.backend) || !resolveSceneProbe()) return resolve(null);
      if (pendingCaptures.has(active.context)) return resolve(null);
      const initialSequence = drawSequence.get(active.context) ?? 0;
      const pending = { observed: false, identity: null };
      pendingCaptures.set(active.context, pending);
      let frameId = 0;
      const finish = result => {
        pendingCaptures.delete(active.context);
        nativeClearTimeout(deadline);
        resolve(result);
      };
      const deadline = nativeSetTimeout(() => { nativeCancelFrame(frameId); finish(null); }, 2500);
      const observe = () => {
        try {
          markGameplayCanvas();
          const entry = resolveSceneProbe();
          const context = entry && getGameplayAuditContext(entry);
          if (!context || context !== active.context) return finish(null);
          const sequence = drawSequence.get(context) ?? 0;
          // Wait for real default-buffer drawing, never reuse an old frame or audit offscreen draw.
          if (sequence <= initialSequence) { frameId = nativeRequestFrame(observe); return; }
          const identity = captureIdentity();
          if (identity?.phase !== "playing" || !Number.isSafeInteger(identity.tick) ||
              !sameIdentity(identity, pending.identity)) return finish(null);
          const png = nativeApply(nativeToDataURL, capturedCanvas, ["image/png"]);
          const audit = typeof runAudit === "function" ? runAudit() : null;
          const end = captureIdentity();
          if (!sameIdentity(identity, end) ||
              drawSequence.get(context) !== sequence || getGameplayAuditContext(resolveSceneProbe() ?? {}) !== context) {
            return finish(null);
          }
          rememberMaterialSlots(entry);
          const cleared = pending.clearedDraw === sequence;
          if (cleared && !clearedSurfaces.has(context)) clearedSurfaces.set(context, ++nextSurfaceId);
          finish({ ...identity, png, audit, timestampMs: performance.now(),
            ...(cleared ? { clearedSurface: clearedSurfaces.get(context) } : {}) });
        } catch { finish(null); }
      };
      // A WebGPU swap texture may be discarded before the following rAF.
      // Read it immediately following submit, while the camera and scene are still bound.
      if (active.backend === "webgpu") pending.capture = observe;
      else frameId = nativeRequestFrame(observe);
    }),
  });
  Object.defineProperty(window, "__pmReadGameplayCanvas", {
    value: () => {
      const canvas = selectGameplayCanvas();
      const active = contexts.get(canvas);
      if (!active) return null;
      const { backend, context } = active;
      const css = canvas.getBoundingClientRect();
      const size = {
        widthPx: context.drawingBufferWidth ?? canvas.width,
        heightPx: context.drawingBufferHeight ?? canvas.height,
        cssWidth: css.width,
        cssHeight: css.height,
      };
      const meta = {
        isSecureContext: Boolean(window.isSecureContext),
        hasNavigatorGpu: Boolean(typeof navigator !== "undefined" && "gpu" in navigator && navigator.gpu),
        ...(firstDrawMs.has(context) ? { firstFrameMs: firstDrawMs.get(context) } : {}),
        deviceLostCount: deviceLostCounts.get(canvas) ?? 0,
        runtimeGpuProbe: readRuntimeGpuProbe(),
        frameTiming: readTiming(context),
        exposure: capturedProbe?.renderer?.domElement === canvas ? capturedProbe.renderer.toneMappingExposure : undefined,
      };
      if (!drawn.has(context)) return null;
      if (backend === "canvas2d") {
        if (context.isContextLost?.()) return null;
        const matched = actionTiming?.context === context && !actionTiming.running && !actionTiming.invalid;
        return { backend, size, software: true, ...meta,
          ...(matched ? { canvasActionIntervals: frameStats.get(context)?.intervals.slice() } : {}) };
      }
      if (backend === "webgpu") {
        const device = configured.get(context);
        const info = adapters.get(device);
        return {
          backend,
          size,
          vendor: info?.vendor,
          renderer: info ? [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ") : undefined,
          software: info?.isFallbackAdapter === true,
          ...meta,
          deviceLostCount: Math.max(meta.deviceLostCount, deviceLostCounts.get(device) ?? 0),
        };
      }
      if (context.isContextLost()) return null;
      const dbg = context.getExtension("WEBGL_debug_renderer_info");
      return {
        backend,
        size,
        vendor: String(context.getParameter(dbg?.UNMASKED_VENDOR_WEBGL ?? context.VENDOR) ?? ""),
        renderer: String(context.getParameter(dbg?.UNMASKED_RENDERER_WEBGL ?? context.RENDERER) ?? ""),
        ...meta,
      };
    },
  });
})()`;

export const IN_PAGE_READ_GAMEPLAY_CANVAS_FN = "window.__pmReadGameplayCanvas?.() ?? null";
export const IN_PAGE_PAUSE_ACTION_TIMING_FN = "window.__pmPauseActionTiming?.()";
export const IN_PAGE_FINISH_ACTION_TIMING_FN = "window.__pmFinishActionTiming?.()";

interface QualityInputTarget {
  x: number;
  y: number;
  endX: number;
  endY: number;
  heldMovement?: boolean;
  boostPoint?: { x: number; y: number };
}

export function inPageQualityInputTarget(hasTouch: boolean): string {
  return `(() => {
    const groups = ${JSON.stringify(hasTouch
      ? [
          ["[data-pm-action=move-forward], [data-control=forward], [data-dir=up], #touch-forward", true],
          ["[data-pm-action=move-right], [data-control=right], [data-dir=right], #touch-right", true],
          ["#touch-boost, [data-control=boost], [data-pm-action=boost], #touch-dash", false],
          ["[data-pm-gesture-zone], [data-pm-gesture-surface]", false],
          ["canvas", false],
        ]
      : [["canvas", false]])};
    const hitPoint = (el, canvas) => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      const x = Math.round(r.left + r.width * (canvas ? .42 : .5));
      const y = Math.round(r.top + r.height * .55);
      const hit = document.elementFromPoint(x, y);
      if (!hit || !el.contains(hit)) return null;
      return { r, x, y };
    };
    const findBoostPoint = (primary) => {
      if (!${JSON.stringify(hasTouch)}) return undefined;
      for (const el of document.querySelectorAll("#touch-boost, [data-control=boost], [data-pm-action=boost], #touch-dash")) {
        if (el === primary) continue;
        const pt = hitPoint(el, false);
        if (pt) return { x: pt.x, y: pt.y };
      }
      return undefined;
    };
    for (const [selector, heldMovement] of groups) {
      for (const el of document.querySelectorAll(selector)) {
        const canvas = el instanceof HTMLCanvasElement;
        const pt = hitPoint(el, canvas);
        if (!pt) continue;
        const boostPoint = findBoostPoint(el);
        if (!canvas) {
          return boostPoint
            ? { x: pt.x, y: pt.y, endX: pt.x, endY: pt.y, heldMovement, boostPoint }
            : { x: pt.x, y: pt.y, endX: pt.x, endY: pt.y, heldMovement };
        }
        const endX = Math.min(innerWidth - 1, pt.x + Math.round(pt.r.width * .15));
        return boostPoint
          ? { x: pt.x, y: pt.y, endX, endY: pt.y, boostPoint }
          : { x: pt.x, y: pt.y, endX, endY: pt.y };
      }
    }
    return null;
  })()`;
}

export async function withQualityGameplayInput(
  send: (...command: QualityInputCommand) => Promise<unknown>,
  target: QualityInputTarget | null, hasTouch: boolean, observe: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (hasTouch) {
    if (!target) return;
    const { x, y, endX, endY, boostPoint } = target;
    let rejectAbort: (reason: unknown) => void = () => {};
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(signal?.reason);
    const runTouch = async (start: { x: number; y: number }, duration: number, inspect?: () => Promise<void>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let release: Promise<unknown> | undefined;
      const endTouch = () => release ??= send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }).catch(() => {});
      try {
        await Promise.race([aborted, send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...start, id: 1 }] })]);
        if (inspect && (x !== endX || y !== endY)) {
          await Promise.race([aborted, send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: endX, y: endY, id: 1 }] })]);
        }
        const elapsed = new Promise<void>(resolve => { timer = setTimeout(resolve, duration); });
        // Gestures must end while the game is observed. Movement buttons stay held through
        // observation so a slow first rendered frame still receives the input.
        const hold = inspect && !target.heldMovement ? elapsed.then(endTouch) : elapsed;
        await Promise.race([aborted, Promise.all([hold, inspect?.()])]);
      } finally {
        clearTimeout(timer);
        await endTouch();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (boostPoint) await runTouch(boostPoint, 65);
      signal?.throwIfAborted();
      await runTouch({ x, y }, target.heldMovement ? 340 : 260, observe);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    return;
  }

  const keys = [
    { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
    { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
    { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
    { key: "w", code: "KeyW", windowsVirtualKeyCode: 87 },
    { key: "d", code: "KeyD", windowsVirtualKeyCode: 68 },
  ];
  try {
    for (const key of keys) await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
    if (target) {
      const { x, y, endX, endY } = target;
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      try {
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: endX, y: endY, button: "left", buttons: 1 });
      } finally {
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y: endY, button: "left", clickCount: 1 }).catch(() => {});
      }
    }
    await observe();
  } finally {
    for (const key of keys) await send("Input.dispatchKeyEvent", { type: "keyUp", ...key }).catch(() => {});
  }
}

/** Construct a page expression: a HUD canvas is not a ready game when the profile requires a hook. */
export function inPageBootReady(requireHook: boolean): string {
  return `(async () => {
    const h = window.__PRESSMAKE__;
    if (typeof h?.isReady === "function" && ((await h.isReady()) !== true || h !== window.__PRESSMAKE__)) return false;
    if (typeof h?.getSnapshot === "function") return true;
    return ${!requireHook} && !!document.querySelector("canvas");
  })()`;
}

export const IN_PAGE_PROBE_RUNTIME_FN = `(() => {
  const canvas = document.createElement("canvas");
  const gl2 = canvas.getContext("webgl2");
  const gl = gl2 || canvas.getContext("webgl");
  let vendor;
  let renderer;
  if (gl) {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    if (dbg) {
      vendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? "");
      renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? "");
    } else {
      vendor = String(gl.getParameter(gl.VENDOR) ?? "");
      renderer = String(gl.getParameter(gl.RENDERER) ?? "");
    }
  }
  let runtimeGpuProbe = null;
  try {
    runtimeGpuProbe =
      window.__PRESSMAKE__?.getGpuCapabilityProbe?.() ??
      window.__PRESSMAKE_GPU_CAPABILITY_PROBE__ ??
      null;
  } catch {}
  return {
    webgl2Available: Boolean(gl2),
    vendor,
    renderer,
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
    hasCanvas: Boolean(document.querySelector("canvas")),
    hasHook: Boolean(window.__PRESSMAKE__ && typeof window.__PRESSMAKE__.getSnapshot === "function"),
    isSecureContext: Boolean(window.isSecureContext),
    hasNavigatorGpu: Boolean(typeof navigator !== "undefined" && "gpu" in navigator && navigator.gpu),
    runtimeGpuProbe,
  };
})()`;

// Take the tick and event baseline in the trusted event's capture phase, before game input handlers.
export const IN_PAGE_ARM_INPUT_DELIVERY_FN = `(() => {
  window.__pmDisarmInputDelivery?.();
  window.__pmInputDelivery = null;
  const events = ["keydown", "touchstart", "pointerdown", "mousedown"];
  const disarm = () => {
    window.__pmControlTrace?.onDelivery(undefined);
    for (const type of events) window.removeEventListener(type, record, { capture: true });
    delete window.__pmDisarmInputDelivery;
  };
  const record = (event) => {
    if (!event.isTrusted) return;
    disarm();
    const snapshot = window.__PRESSMAKE__?.getSnapshot?.();
    if (snapshot?.phase === "playing" && Array.isArray(snapshot.recentEvents)) {
      window.__pmBeginActionTiming?.(snapshot);
      const contact = event.pointerType === "touch" ? event : event.changedTouches?.[0];
      const target = event.target;
      const gameplayTarget = !!target?.closest?.("canvas, [data-pm-gesture-surface], [data-pm-gesture-zone], [data-pm-action], [data-pm-control], [data-control], button") &&
        !target?.closest?.("[data-pressmake-start], [data-pressmake-restart], [role=dialog], [data-pm-outcome]") &&
        !/^(?:btn-)?(?:hud-)?(?:start|restart|replay|pause|resume|mute|audio|sound|settings|menu|close|back|replay-hint)(?:-btn)?$/i.test(
          target?.closest?.("button, [data-pm-control]")?.getAttribute("data-pm-control") || target?.closest?.("button")?.id || "");
      window.__pmInputDelivery = {
        responseTiming: { delivered: globalThis.performance?.now(), frames: [], samples: [], hidden: false },
        tick: snapshot.tick,
        recentEvents: [...snapshot.recentEvents],
        snapshot: structuredClone(snapshot),
        ...(contact ? { nativeTouch: { x: contact.clientX, y: contact.clientY, gameplayTarget } } : {}),
      };
    }
  };
  window.__pmDisarmInputDelivery = disarm;
  if (window.__pmControlTrace) window.__pmControlTrace.onDelivery(record);
  else for (const type of events) window.addEventListener(type, record, true);
})()`;

export const IN_PAGE_READ_INPUT_DELIVERY_FN = "window.__pmInputDelivery ?? null";

export function inPageInstallRecorder(gameplayMode: GameplayVerificationMode, extendedReplay = false, sampleSubsteps = false): string {
  return `(() => {
  if (window.__pmRecActive) return;
  const recordPhaseChanges = ${gameplayMode !== "action"};
  window.__pmRecActive = true;
  window.__pmSamples = [];
  window.__pmRecorderErrors = [];
  window.__pmSawPlaying = false;
  let restart;
  const VALID_PHASES = new Set(["menu", "playing", "paused", "upgrade", "cleared", "failed"]);
  const sample = () => {
    try {
      const s = window.__PRESSMAKE__ && window.__PRESSMAKE__.getSnapshot ? window.__PRESSMAKE__.getSnapshot() : null;
      if (restart && !restart.after) {
        // Start a fresh trajectory at the first playable or menu rollback.
        // Keep its samples even if the host is blocked returning from input.
        if (!Number.isSafeInteger(s?.tick)) throw new Error("Invalid restart sample");
        if (s.tick < restart.before.tick && (s.phase === "playing" || s.phase === "menu")) {
          restart.after = structuredClone(s);
          window.__pmSamples = [];
          window.__pmSawPlaying = false;
        }
      }
      if (s?.phase !== "playing") window.__pmPauseActionTiming?.();
      if (!s || typeof s !== "object") {
        if (window.__pmSawPlaying) {
          window.__pmRecorderErrors.push("getSnapshot() returned null or non-object during playing");
        }
      } else if (typeof s.phase !== "string" || !VALID_PHASES.has(s.phase)) {
        if (window.__pmSawPlaying) {
          window.__pmRecorderErrors.push("getSnapshot() returned missing or invalid phase (" + String(s.phase) + ") during playing");
        }
      } else if (s.phase === "playing" || (recordPhaseChanges && window.__pmSawPlaying)) {
        window.__pmSawPlaying = true;
        if (typeof s.tick !== "number" || !Number.isFinite(s.tick)) {
          window.__pmRecorderErrors.push("getSnapshot() missing finite numeric tick during playing");
        } else {
          const arr = window.__pmSamples;
          const prev = arr.length > 0 ? arr[arr.length - 1] : null;
          if (prev && window.__pmRestartEnds?.has(prev.tick)) return;
          if (!prev || prev.tick !== s.tick || prev.phase !== s.phase ||
              (restart?.after && !recordPhaseChanges && prev.metrics?.score !== s.metrics?.score)) {
            arr.push(structuredClone(s));
            const timing = window.__pmInputDelivery?.responseTiming;
            if (timing && timing.samples.length < 2400) timing.samples.push([s.tick, globalThis.performance?.now()]);
            if (arr.length > ${extendedReplay ? 3000 : 400}) arr.shift();
          }
        }
      }
    } catch (err) {
      window.__pmRecorderErrors.push("getSnapshot() threw during recording: " + (err && err.message ? err.message : String(err)));
    }
  };
  window.__pmSampleNow = sample;
  // Action trajectories and targeted idle retries can observe actual intermediate steps.
  // The recorder already coalesces repeated notifications for the same tick.
  if (!recordPhaseChanges || ${sampleSubsteps}) window.__pmSampleFixedStep = sample;
  // The trace runs before game handlers. Also sample on bubble while the
  // host is still awaiting native input or the next round trip.
  window.__pmRestart = {
    get observed() { return !!restart?.after; },
    arm() {
      window.__pmControlTrace?.onDelivery(event => {
        if (!event.isTrusted || !(event.code === "KeyR" || event.target?.closest?.('${REAL_RESTART_SELECTORS.join(",")}'))) return;
        try {
          restart = { before: structuredClone(window.__PRESSMAKE__.getSnapshot()) };
        } catch (error) {
          window.__pmRecorderErrors.push("Restart capture failed: " + error);
        }
      });
    },
    take() {
      window.__pmControlTrace?.onDelivery(undefined);
      const boundary = restart;
      restart = undefined;
      // Keep the existing recording window for generic and sandbox games.
      if (recordPhaseChanges || !boundary?.after) {
        window.__pmSamples = [];
        window.__pmSawPlaying = false;
      }
      return boundary;
    },
  };
  if (typeof window.addEventListener === "function") {
    // Auto-running games can already be playing while the host measures the
    // first screen. Boot duration differs across runs. Anchor comparisons to
    // the first trusted Start gesture, before it unlocks audio or changes state.
    // Do not discard errors or a single gameplay observation once input is armed.
    const begin = event => {
      if (!event.isTrusted) return;
      for (const name of startEvents) window.removeEventListener(name, begin, { capture: true });
      if (window.__pmDisarmInputDelivery || window.__pmInputDelivery) return;
      if (window.__pmSawPlaying) {
        window.__pmSamples = [];
        window.__pmSawPlaying = false;
      }
    };
    const startEvents = ["pointerdown", "touchstart", "mousedown", "keydown"];
    if (recordPhaseChanges) for (const name of startEvents) window.addEventListener(name, begin, true);
    const sampleRestart = event => {
      if (restart && !restart.after && event.isTrusted) sample();
    };
    for (const type of [...startEvents, "keyup"]) window.addEventListener(type, sampleRestart);
    const sampleStart = event => {
      if (!window.__pmSawPlaying) sample();
      else sampleRestart(event);
    };
    window.addEventListener("click", sampleStart, false);
    window.addEventListener("touchend", sampleStart, false);
    window.addEventListener("pointerup", sampleStart, false);
  }
  const tick = stamp => {
    const timing = window.__pmInputDelivery?.responseTiming;
    if (timing && timing.frames.length < 2400) {
      if (globalThis.document?.visibilityState === "hidden") timing.hidden = true;
      timing.frames.push(stamp);
    }
    sample();
    window.requestAnimationFrame(tick);
  };
  window.requestAnimationFrame(tick);
})()`;
}

export const IN_PAGE_CLEAR_RECORDER_FN = `(() => {
  window.__pmSamples = [];
  window.__pmRecorderErrors = [];
  window.__pmSawPlaying = false;
  delete window.__pmRestartEnds;
})()`;

export const IN_PAGE_DRAIN_RECORDER_FN = `(() => {
  window.__pmSampleNow?.();
  const samples = window.__pmSamples ? [...window.__pmSamples] : [];
  const errors = window.__pmRecorderErrors ? [...window.__pmRecorderErrors] : [];
  const delivery = window.__pmInputDelivery;
  if (delivery?.responseTiming && delivery !== window.__pmDrainedDelivery && samples.length && samples.at(-1).tick >= delivery.tick) {
    samples.at(-1).__pmDelivery = delivery;
    window.__pmDrainedDelivery = delivery;
  }
  window.__pmSamples = [];
  window.__pmRecorderErrors = [];
  delete window.__pmRestartEnds;
  return { samples, errors };
})()`;

export interface StartTarget {
  visible: boolean;
  enabled: boolean;
  selector?: string;
  reason?: string;
  x: number;
  y: number;
  canvas?: boolean;
  safeKey?: boolean;
}

// Both drivers evaluate the same hit test and deliver native input at the tested point.
export const IN_PAGE_FIND_START_TARGET = String.raw`(() => {
  const interactive = 'button, [role="button"], input, select, textarea, a[href], [contenteditable]';
  const startLabel = /^(?:start|play|begin)(?: (?:game|now))?$|^(?:开始|开始游戏|进入游戏|立即开始|开始试玩|开玩)$/i;
  const selectors = ['[data-pressmake-start]', '#btn-start', '[data-pm-action="start"]', '[data-pm-control="start"]',
    'button, [role="button"], input[type="button"], input[type="submit"]'];
  let blocked;
  for (const selector of selectors) {
    for (const el of document.querySelectorAll(selector)) {
      if (selector === selectors.at(-1) && !startLabel.test((el.getAttribute("aria-label") || el.value || el.textContent || "").trim())) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const x = Math.floor((Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2);
      const y = Math.floor((Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2);
      const hit = document.elementFromPoint(x, y);
      const disabled = el.matches(":disabled") || el.closest('[inert], [aria-disabled="true"]') || getComputedStyle(el).pointerEvents === "none";
      if (disabled || !hit || !el.contains(hit)) {
        blocked ??= { visible: true, enabled: false, x, y, reason: disabled ? "disabled" : "obscured" };
        continue;
      }
      return { visible: true, enabled: true, x, y, selector: el.id ? "#" + CSS.escape(el.id)
        : document.querySelector(selector) === el && selector !== selectors.at(-1) ? selector : undefined };
    }
  }
  const x = Math.floor(innerWidth / 2), y = Math.floor(innerHeight / 2);
  const center = document.elementFromPoint(x, y);
  return blocked ?? { visible: false, enabled: false, x, y,
    canvas: center?.tagName === "CANVAS" && !center.closest(interactive), safeKey: !document.activeElement?.closest(interactive) };
})()`;

export async function runStartProbe(options: {
  locate: () => Promise<StartTarget>;
  tap: (x: number, y: number) => Promise<void>;
  space: () => Promise<void>;
  isPlaying: () => Promise<boolean>;
  delay: (ms: number) => Promise<void>;
  touch: boolean;
  trace: InputTraceStep[];
  requirePlaying: boolean;
  hasReplayInput?: boolean;
  width: number;
  height: number;
}): Promise<boolean> {
  const readyDeadline = Date.now() + 1000;
  let target = await options.locate();
  while (target.visible && !target.enabled && Date.now() < readyDeadline) {
    await options.delay(40);
    target = await options.locate();
  }
  if (target.visible && !target.enabled) throw new Error("Start control is " + target.reason);
  // A canvas tap or Space can itself be a move. Leave an auto-started game
  // untouched until the declared input, including in its independent idle run.
  if (!target.visible && options.requirePlaying && options.hasReplayInput) {
    const playing = await readWithin({ readSnapshot: options.isPlaying }, 2500);
    if (playing === undefined) throw new Error("Timed out checking playing phase before start input");
    if (playing) return false;
  }
  if (target.visible || target.canvas) {
    options.trace.push(target.selector ? { tick: 0, action: "click_selector", selector: target.selector }
      : { tick: 0, action: "pointer_tap", xRatio: target.x / options.width, yRatio: target.y / options.height });
    await options.tap(target.x, target.y);
  } else if (!options.touch && target.safeKey) {
    options.trace.push({ tick: 0, action: "key_down", key: "Space" });
    await options.space();
    options.trace.push({ tick: 0, action: "key_up", key: "Space" });
  } else {
    throw new Error("No actionable start control or gameplay surface");
  }
  if (options.requirePlaying) {
    // Bound even a hook that returns a promise that never settles.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Start input did not transition game out of 'menu' to 'playing'")), 2500);
    });
    try {
      while (!(await Promise.race([options.isPlaying(), expired]))) {
        await Promise.race([options.delay(40), expired]);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return target.visible;
}

export const REAL_RESTART_SELECTORS = ['[data-pm-action="restart"]', "#btn-hud-restart", "#btn-restart"] as const;

export const IN_PAGE_ARM_RESTART_FN = `(() => {
  ${IN_PAGE_CLEAR_RECORDER_FN};
  window.__pmRestart?.arm();
})()`;

export const IN_PAGE_TAKE_RESTART_FN = `(() => {
  const boundary = window.__pmRestart?.take();
  if (window.__pmRecorderErrors?.length) throw new Error(window.__pmRecorderErrors.slice(0, 3).join(" | "));
  return boundary ?? null;
})()`;

// Return pointer control to the browser before clicking a restart control.
// Pointer-locked games may expose that control in their pause overlay.
export const IN_PAGE_RELEASE_POINTER_LOCK_FN = `(async () => {
  if (!document.pointerLockElement) return;
  await new Promise(resolve => {
    const finish = () => {
      document.removeEventListener("pointerlockchange", finish);
      clearTimeout(timeout);
      resolve();
    };
    const timeout = setTimeout(finish, 750);
    document.addEventListener("pointerlockchange", finish);
    document.exitPointerLock();
  });
  if (document.pointerLockElement) throw new Error("Pointer lock did not release before restart");
})()`;
