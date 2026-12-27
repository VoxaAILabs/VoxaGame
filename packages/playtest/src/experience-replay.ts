import { readWithin, waitForReplayCondition } from "./replay-condition.js";
import { browserKeyEvent } from "./browser-keys.js";
import { createInputScope, runTimedInput } from "./timed-input.js";
import type {
  ExperienceProbe,
  GameSnapshot,
  InputTraceStep,
  MobileGestureProbeEvidence,
  ViewportPreset,
} from "@pressmake/protocol";
import { canonicalJson, GameSnapshotSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  describeInteractiveSnapshotDiff, evaluateSameTickDifferential, isClockMetricKey, isFrameTimingKey, isNonDeterministicAudioAmplitudeKey,
  type InputDeliveryBoundary, type ReplayResponse,
} from "./core-assertions.js";
import { summarizeRepresentativeCadence, type BehaviorSummary } from "./frame-cadence.js";
import { readFile } from "node:fs/promises";
import { decodeStandardPngRgba } from "./png.js";
import type { DrainedTrajectory, QualityInputCommand } from "./assertion-primitives.js";

type BaseInput = ExperienceProbe["desktop"][number];
type Point = Extract<BaseInput, { type: "tap" }>["at"];

function gameplayMetric(name: string) {
  return !isClockMetricKey(name) && !isFrameTimingKey(name) && !isNonDeterministicAudioAmplitudeKey(name);
}

export type ExtendedExperienceProbe = ExperienceProbe;

export interface ReplayDriver {
  softwareRendering?: boolean;
  signal?: AbortSignal | undefined;
  beforeStep?: (index: number) => Promise<void>;
  send: (...args: QualityInputCommand) => Promise<unknown>;
  evaluate: (script: string) => Promise<unknown>;
  readSnapshot: () => Promise<GameSnapshot | null>;
  pause: (ms: number) => Promise<void>;
}

export function resolveExperienceProbeSequence(
  probe: ExperienceProbe | ExtendedExperienceProbe,
  view: ViewportPreset,
): readonly BaseInput[] {
  return view.id === "mobile-landscape" ? probe[view.id] ?? probe.mobile : probe[view.id];
}

const inPageGestureZones = `(() => {
  const entries = globalThis.__PRESSMAKE__?.getUiLayout?.() ?? globalThis.__PRESSMAKE_UI_LAYOUT__;
  return Array.isArray(entries) ? entries.slice(0, 64).filter(entry => entry && entry.visible !== false &&
    ["gesture-zone", "direct-touch"].includes(entry.kind) && typeof entry.id === "string" &&
    Array.isArray(entry.rectCss) && entry.rectCss.length === 4 && entry.rectCss.every(Number.isFinite)) : [];
})()`;

async function locate(point: Point, view: ViewportPreset, driver: Pick<ReplayDriver, "evaluate">) {
  if ("x" in point) return { x: point.x * (view.width - 1), y: point.y * (view.height - 1) };
  const target = await driver.evaluate(
    "(() => {" +
      "const id = " + JSON.stringify(point.target) + ";" +
      'const key = CSS.escape(id);' +
      'for (const el of document.querySelectorAll(`[data-pm-action="${key}"], [data-pm-gesture-zone="${key}"]`)) {' +
      "  const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;" +
      "  if (r.width && r.height && el.contains(document.elementFromPoint(x,y))) return {x,y}; }" +
      "const declared = " + inPageGestureZones + ";" +
      "for (const zone of declared.filter(entry => entry.id === id || entry.actionIds?.includes(id))) {" +
      "  const [left, top, width, height] = zone.rectCss; const x = left + width / 2, y = top + height / 2;" +
      "  const hit = document.elementFromPoint(x, y);" +
      '  if (width >= 44 && height >= 44 && hit?.closest("canvas, [data-pm-gesture-surface], [data-pm-gesture-zone]")) return {x,y};' +
      "}" +
      "return null;" +
    "})()",
  );
  if (typeof target !== "object" || !target || !("x" in target) || !("y" in target) ||
      typeof target.x !== "number" || typeof target.y !== "number" ||
      !(target.x >= 0 && target.x < view.width && target.y >= 0 && target.y < view.height)) {
    throw new Error("Cannot reach visible data-pm-action=" + point.target + " on " + view.id);
  }
  return { x: target.x, y: target.y };
}

export function replayControls(driver: ReplayDriver, view: ViewportPreset, tick = 0, trace?: InputTraceStep[], singleKey = false) {
  const scope = createInputScope({
    async key(code, down, modifiers) {
      await driver.send("Input.dispatchKeyEvent", {
        type: down ? "rawKeyDown" : "keyUp", ...browserKeyEvent(code, modifiers),
      });
      if (!trace) return;
      // Never let a second, trace-only read hold up release after a failed observation.
      const eventTick = down && singleKey ? tick : (await readWithin(driver, 1000))?.tick ?? tick;
      trace.push({ tick: eventTick, action: down ? "key_down" : "key_up", key: code });
    },
    async pointer(command) {
      if (command.method !== "Input.dispatchMouseEvent") throw Error("Expected a desktop mouse event");
      const { button, buttons, modifiers, type, x, y } = command.params;
      await driver.send(command.method, command.params);
      trace?.push({ tick: (await readWithin(driver, 1000))?.tick ?? tick,
        action: "mouse_button", down: type === "mousePressed", button, buttons, modifiers,
        xRatio: x / view.width, yRatio: y / view.height });
    },
  }, view.hasTouch, driver.signal ?? new AbortController().signal);
  const pointAt = (x: number, y: number) => ({
    x: Math.min(view.width - 1, Math.round(x * view.width)),
    y: Math.min(view.height - 1, Math.round(y * view.height)),
  });
  return { scope, pointAt };
}

/** Send real, bounded browser inputs. The project supplies data only, never an evaluation script. */
export async function replayExperience(
  probe: ExperienceProbe | ExtendedExperienceProbe, view: ViewportPreset, driver: ReplayDriver, trace: InputTraceStep[],
): Promise<string> {
  return replaySequence(probe, resolveExperienceProbeSequence(probe, view), view, driver, trace);
}

/** Reuse the same real input engine for an explicitly scoped single-viewport inspection. */
export async function replaySequence(
  probe: Pick<ExperienceProbe, "action" | "expected" | "settleMs" | "metric" | "finalState">, sequence: readonly BaseInput[],
  view: ViewportPreset, driver: ReplayDriver, trace: InputTraceStep[],
): Promise<string> {
  const before = await driver.readSnapshot();
  if (!before || before.phase !== "playing") throw new Error("Representative action requires a playing frame");
  for (const [index, input] of sequence.entries()) {
    await driver.beforeStep?.(index);
    const stepStart = (await driver.readSnapshot()) ?? before;
    if (stepStart.seed !== before.seed) throw new Error("Replay switched to a different game run");
    const tick = stepStart.tick;
    if (input.type === "wait") {
      await waitForReplayCondition(input.until, driver, before);
    } else if (input.type === "key" || input.type === "chord") {
      const { scope, pointAt } = replayControls(driver, view, tick, trace, input.type === "key");
      try {
        if (input.type === "chord" && (input.downMs || input.upMs)) {
          await runTimedInput(scope, input, pointAt, ms => driver.pause(ms), () => {});
        } else {
          if (input.type === "chord" && input.at) scope.aim(pointAt(input.at.x, input.at.y));
          await scope.keys.press(input.type === "key" ? [input.code] : input.codes, scope.signal);
          if (input.until) await waitForReplayCondition(input.until, driver, stepStart, tick);
          else await driver.pause(input.holdMs ?? (input.type === "key" ? 90 : 120));
        }
      } finally {
        await scope.finish();
      }
    } else if (input.type === "multiTap") {
      const coords: Array<{ x: number; y: number }> = [];
      for (const pt of input.points) {
        coords.push(await locate(pt, view, driver));
      }
      for (const pos of coords) {
        trace.push({
          tick,
          action: "pointer_tap",
          xRatio: Math.max(0, Math.min(1, pos.x / view.width)),
          yRatio: Math.max(0, Math.min(1, pos.y / view.height)),
        });
      }
      if (view.hasTouch || coords.length > 1) {
        // Chromium CDP Input.dispatchTouchEvent starts all simultaneous touches in ONE touchStart
        // and cleanly releases all active fingers with an empty touchPoints array in touchEnd.
        const touchPoints = coords.map((pt, i) => ({ ...pt, id: i + 1 }));
        await driver.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints,
        });
        try {
          if (input.until) await waitForReplayCondition(input.until, driver, stepStart, tick);
          else await driver.pause(input.holdMs ?? 120);
        } finally {
          await driver.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
        }
      } else if (coords.length === 1) {
        const pos = coords[0]!;
        await driver.send("Input.dispatchMouseEvent", { type: "mousePressed", ...pos, button: "left", buttons: 1, clickCount: 1 });
        try {
          if (input.until) await waitForReplayCondition(input.until, driver, stepStart, tick);
          else await driver.pause(input.holdMs ?? 120);
        } finally {
          await driver.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...pos, button: "left", buttons: 0, clickCount: 1 });
        }
      }
    } else {
      const start = await locate(input.type === "drag" ? input.from : input.at, view, driver);
      const end = input.type === "drag" ? await locate(input.to, view, driver) : start;
      const xy = { xRatio: start.x / view.width, yRatio: start.y / view.height };
      trace.push(input.type === "tap" ? { tick, action: "pointer_tap", ...xy }
        : { tick, action: "pointer_drag", ...xy, toXRatio: end.x / view.width, toYRatio: end.y / view.height });
      if (view.hasTouch) await driver.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...start, id: 1 }] });
      else await driver.send("Input.dispatchMouseEvent", { type: "mousePressed", ...start, button: "left", buttons: 1, clickCount: 1 });
      try {
        if (input.type === "drag") {
          const steps = Math.max(1, Math.min(32, Math.round(input.steps ?? 8)));
          const stepDelayMs =
            input.durationMs !== undefined && input.durationMs > 0
              ? Math.max(4, Math.round(input.durationMs / steps))
              : 16;
          for (let i = 1; i <= steps; i++) {
            const pos = { x: start.x + (end.x - start.x) * i / steps, y: start.y + (end.y - start.y) * i / steps };
            if (view.hasTouch) await driver.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...pos, id: 1 }] });
            else await driver.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...pos, button: "left", buttons: 1 });
            await driver.pause(stepDelayMs);
          }
          // A real virtual stick stays deflected until the finger comes up.
          // Hold the end of the same native gesture, without re-sending events.
          if (input.until) await waitForReplayCondition(input.until, driver, stepStart, tick, true);
          else if (input.holdMs) await driver.pause(input.holdMs);
        } else if (input.holdMs && input.holdMs > 0) {
          await driver.pause(input.holdMs);
        }
      } finally {
        if (view.hasTouch) {
          await driver.send("Input.dispatchTouchEvent", {
            type: input.type === "drag" && input.cancel ? "touchCancel" : "touchEnd",
            touchPoints: [],
          });
        } else {
          await driver.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...end, button: "left", buttons: 0, clickCount: 1 });
        }
      }
    }
    await driver.pause(65);
  }
  await driver.pause(probe.settleMs ?? 100);
  let after = await driver.readSnapshot();
  if (probe.metric && before.metrics[probe.metric.name] !== probe.metric.equals) {
    // Rendering and physics progress at different wall-clock rates in an offscreen viewport.
    // Observe the real transition without re-sending input or advancing the game hook.
    const { name, equals } = probe.metric;
    for (let remaining = outcomeWaitAllowance(probe);
      after && after.seed === before.seed && after.metrics[name] !== equals && remaining > 0; remaining -= 100) {
      await driver.pause(Math.min(100, remaining));
      after = await driver.readSnapshot();
    }
  }
  if (!after || after.seed !== before.seed) throw new Error("Missing representative action result in the same run");
  if (probe.metric && (!gameplayMetric(probe.metric.name) ||
      !Object.hasOwn(before.metrics, probe.metric.name) || !Object.hasOwn(after.metrics, probe.metric.name))) {
    throw new Error("Need a gameplay metric before and after input: " + probe.metric.name);
  }
  if (probe.finalState) {
    const { name, equals } = probe.finalState;
    if (!probe.metric || !gameplayMetric(name)) throw new Error("A gameplay metric is required");
    if (after.metrics[name] !== equals) {
      throw new Error(name + " final state " + JSON.stringify(after.metrics[name]) + "; required " + JSON.stringify(equals));
    }
  }
  if (probe.metric) {
    const { name, equals } = probe.metric;
    if (before.metrics[name] === equals || after.metrics[name] !== equals) {
      throw new Error(name + " transitioned " + JSON.stringify(before.metrics[name]) + " → " +
        JSON.stringify(after.metrics[name]) + "; required a transition to " + JSON.stringify(equals));
    }
  }
  return probe.action + " • Expected on screen: " + probe.expected +
    (probe.metric ? " • Observed " + probe.metric.name + " → " + JSON.stringify(probe.metric.equals) : " • Inputs delivered; inspect the captured result.");
}

function outcomeWaitAllowance(probe: Pick<ExperienceProbe, "metric" | "settleMs">): number {
  return probe.metric ? Math.min(3000, Math.max(750, 2 * (probe.settleMs ?? 100))) : 0;
}

/** Leave room for the same sequence in an independent idle run, including compositor and CDP latency. */
export function replayControlDuration(probe: ExperienceProbe | ExtendedExperienceProbe, view: ViewportPreset): number {
  const sequence = resolveExperienceProbeSequence(probe, view);
  const gestures = sequence.reduce((ms, input) =>
    ms + 150 + (
      "until" in input && input.until
        ? input.until.timeoutMs + (input.type === "drag" ? (input.durationMs ?? 280) : 0)
        : input.type === "key"
        ? input.holdMs ?? 90
        : input.type === "chord" || input.type === "multiTap"
          ? input.holdMs ?? 120
          : input.type === "drag"
            ? (input.durationMs ?? 280) + (input.holdMs ?? 0)
            : input.type === "tap" ? input.holdMs ?? 0 : 0
    ), 0);
  return gestures + (probe.settleMs ?? 100) + outcomeWaitAllowance(probe) + 600;
}

export interface GestureProbeSpec {
  readonly gestureType: "tap" | "hold" | "swipe" | "cancel";
  readonly zoneId?: string;
  readonly actionId?: string;
  readonly from: Point;
  readonly to?: Point;
  /** Hold duration in ms (for `hold`, defaults to 180ms >= 160ms). */
  readonly holdMs?: number;
  /** Swipe duration in ms (defaults to 140ms). */
  readonly durationMs?: number;
  /** Interpolated swipe steps (defaults to 8). */
  readonly steps?: number;
  /** Optional metric name expected to change (or stay unchanged on cancel/blocked). */
  readonly expectMetricName?: string;
  /** When true, asserts ZERO gameplay state/metric change occurred (e.g. cancelled or menu-blocked gesture). */
  readonly expectNoCommit?: boolean;
  /** Independent no-input state at the observed tick, needed to verify blocked input. */
  readonly readIdleSnapshot?: (tick: number) => GameSnapshot | undefined;
}

/**
 * Dispatches an explicit native touch gesture probe (tap, >=160ms hold, directional swipe with
 * explicit duration + steps, or touchCancel) against a declared zone and returns verifiable
 * `MobileGestureProbeEvidence`.
 */
export async function runMobileGestureProbe(
  spec: GestureProbeSpec,
  view: ViewportPreset,
  driver: ReplayDriver,
): Promise<MobileGestureProbeEvidence> {
  if (!view.hasTouch) throw new Error(`A native touch viewport is required for ${spec.gestureType}`);
  if (spec.gestureType === "swipe" && !spec.to) throw new Error("A swipe requires an endpoint");
  const before = await driver.readSnapshot();
  const start = await locate(spec.from, view, driver);
  const end = spec.to ? await locate(spec.to, view, driver) : start;
  const startedAt = performance.now();

  const isQuickTap = spec.gestureType === "tap" && !(spec.holdMs && spec.holdMs > 0);
  if (isQuickTap) {
    // Pipeline touchStart + touchEnd with a deterministic 16ms CDP event delta so slow
    // browser IPC or main-thread stalls cannot cross the 160ms hold threshold and
    // reclassify a native tap as a hold.
    const timestamp = Date.now() / 1000;
    await Promise.all([
      driver.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        timestamp,
        touchPoints: [{ ...start, id: 1 }],
      }),
      driver.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        timestamp: timestamp + 0.016,
        touchPoints: [],
      }),
    ]);
  } else {
    await driver.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ ...start, id: 1 }],
    });

    try {
      if (spec.gestureType === "hold") {
        await driver.pause(Math.min(1500, Math.max(160, spec.holdMs ?? 200)));
      } else if (spec.gestureType === "swipe" || spec.gestureType === "cancel") {
        const steps = Math.max(2, Math.min(32, Math.round(spec.steps ?? 8)));
        const durationMs = Math.min(800, Math.max(32, Math.round(spec.durationMs ?? 140)));
        const stepPause = Math.max(4, Math.round(durationMs / steps));
        for (let i = 1; i <= steps; i++) {
          const pos = {
            x: start.x + ((end.x - start.x) * i) / steps,
            y: start.y + ((end.y - start.y) * i) / steps,
          };
          await driver.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ ...pos, id: 1 }],
          });
          await driver.pause(stepPause);
        }
      } else if (spec.holdMs && spec.holdMs > 0) {
        await driver.pause(spec.holdMs);
      }
    } finally {
      await driver.send("Input.dispatchTouchEvent", {
        type: spec.gestureType === "cancel" ? "touchCancel" : "touchEnd",
        touchPoints: [],
      });
    }
  }

  await driver.pause(60);
  const after = await driver.readSnapshot();
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  let stateChanged = false;
  const idle = after && spec.readIdleSnapshot?.(after.tick);
  const comparable = before && after && before.seed === after.seed && before.sceneId === after.sceneId && after.tick >= before.tick;
  const observedAgainstIdle = comparable && idle && idle.seed === after.seed && idle.sceneId === after.sceneId && idle.tick === after.tick;
  if (comparable) {
    const reference = observedAgainstIdle ? idle : before;
    if (spec.expectMetricName) {
      stateChanged = reference.metrics[spec.expectMetricName] !== after.metrics[spec.expectMetricName];
    } else {
      stateChanged =
        reference.phase !== after.phase ||
        JSON.stringify(reference.metrics) !== JSON.stringify(after.metrics);
    }
  }

  return {
    viewportId: view.id,
    gestureType: spec.gestureType,
    ...(spec.zoneId ? { zoneId: spec.zoneId } : {}),
    ...(spec.actionId ? { actionId: spec.actionId } : {}),
    dispatched: true,
    stateChanged,
    ...(spec.expectNoCommit && observedAgainstIdle ? { committedOnBlockedOrCancelled: stateChanged } : {}),
    durationMs,
  };
}

/** Selects a representative native gesture from the game's reachable input zones. */
export async function findDeclaredMobileGesture(view: ViewportPreset, driver: Pick<ReplayDriver, "evaluate">): Promise<GestureProbeSpec | undefined> {
  if (!view.hasTouch) return undefined;
  const zones = await driver.evaluate(inPageGestureZones) as Array<{ id: string; paradigm?: string; actionIds?: string[] }> | null;
  if (!Array.isArray(zones)) return undefined;
  const zone = zones.find((item) => item.actionIds?.includes("light-attack")) ?? zones.find((item) => item.actionIds?.length);
  if (!zone) return undefined;
  const from = { target: zone.id };
  const actionId = zone.actionIds![0]!;
  if (zone.paradigm === "one-thumb-drag-steer" || zone.paradigm === "floating-stick-minimal-arc") {
    const start = await locate(from, view, driver);
    return { gestureType: "swipe", from, to: { x: Math.min(0.96, (start.x + 58) / (view.width - 1)), y: start.y / (view.height - 1) }, zoneId: zone.id, actionId };
  }
  return { gestureType: zone.paradigm === "steer-zones" ? "hold" : "tap", from, zoneId: zone.id, actionId };
}

/** Compare the same simulation ticks, including event and object changes.
 * Latency is the first sampled state consequence after trusted input delivery.
 * Browser animation intervals describe scheduling, not display presentation. */
interface ResponseInput {
  delivery: (InputDeliveryBoundary & { responseTiming?: {
    delivered: number; samples: [number, number][]; frames: number[]; hidden: boolean;
  } }) | null;
  active: DrainedTrajectory;
  control: DrainedTrajectory;
}

export function summarizeBehavior(params: ResponseInput & {
  artifactDigestHex: string;
  viewport: Pick<ViewportPreset, "id" | "width" | "height">;
  input: unknown;
}): BehaviorSummary | undefined {
  const response = measureReplayResponse(params);
  const { viewport } = params;
  return response && {
    ...response, artifactDigestHex: params.artifactDigestHex, inputDigest: sha256Hex(canonicalJson(params.input)),
    viewport: { id: viewport.id, width: viewport.width, height: viewport.height },
  };
}

function measureReplayResponse({ delivery, active, control }: ResponseInput): ReplayResponse | undefined {
  if (!delivery?.snapshot || active.violations.length || control.violations.length) return undefined;
  const start = GameSnapshotSchema.safeParse(delivery.snapshot).data;
  if (!start) return undefined;
  const idle = new Map(control.points.map(p => [p.tick, p.snapshot]));
  const idleStart = idle.get(delivery.tick);
  if (!idleStart || start.tick !== delivery.tick || start.phase !== "playing" ||
      describeInteractiveSnapshotDiff(idleStart, start, "idle", "start", true).length) return undefined;
  let firstTick: number | undefined;
  let matchedTicks = 0, stateChangeCount = 0, idleChangeCount = 0, differentFromIdleCount = 0;
  const changes = (a: GameSnapshot, b: GameSnapshot) => describeInteractiveSnapshotDiff(a, b, "a", "b", true).length;
  for (const { tick, snapshot } of active.points) {
    if (tick <= start.tick) continue;
    const reference = idle.get(tick);
    if (!reference) continue;
    if (snapshot.seed !== start.seed || reference.seed !== start.seed ||
        snapshot.sceneId !== start.sceneId || reference.sceneId !== start.sceneId) return undefined;
    matchedTicks++;
    const difference = changes(reference, snapshot);
    if (difference && firstTick === undefined) firstTick = tick;
    differentFromIdleCount = Math.max(differentFromIdleCount, difference);
    stateChangeCount = Math.max(stateChangeCount, changes(start, snapshot));
    idleChangeCount = Math.max(idleChangeCount, changes(idleStart, reference));
  }
  if (!matchedTicks) return undefined;
  const timing = delivery.responseTiming;
  const stamps = timing && !timing.hidden && Array.isArray(timing.frames) ? timing.frames : undefined;
  const cadence = summarizeRepresentativeCadence(stamps);
  const sample = firstTick !== undefined && stamps && Array.isArray(timing?.samples)
    ? timing.samples.find(p => Array.isArray(p) && p[0] === firstTick)?.[1] : undefined;
  const latency = sample !== undefined && timing ? sample - timing.delivered : NaN;
  return {
    seed: start.seed, sceneId: start.sceneId,
    deliveryTick: delivery.tick, matchedTicks,
    firstFeedbackTicks: firstTick === undefined ? null : firstTick - delivery.tick,
    firstFeedbackMs: Number.isFinite(latency) && latency >= 0 ? Number(latency.toFixed(2)) : null,
    stateChangeCount, idleChangeCount, differentFromIdleCount, frameIntervals: cadence?.intervals ?? 0,
    rafP50Ms: cadence?.medianFrameIntervalMs ?? null, rafP95Ms: cadence?.p95FrameIntervalMs ?? null,
    rafP99Ms: cadence?.p99FrameIntervalMs ?? null,
  };
}

// The simulation may advance twice per paint. A later change of sampling
// phase can hide every exact match for a sustained result, even after the
// trusted input and its first effect were both observed at identical ticks.
// Never synthesize samples for the differential, timing, audio or restart.
function sustainedResultBetweenIdleTicks(
  { name, equals }: NonNullable<ExperienceProbe["metric"]>,
  { active, control, delivery }: ResponseInput,
  idle: ReadonlyMap<number, GameSnapshot>,
): number {
  const start = GameSnapshotSchema.safeParse(delivery?.snapshot).data;
  const first = active.points[0]?.snapshot;
  if (!start || !delivery || start.tick !== delivery.tick || !first || first.tick > start.tick ||
      !Object.hasOwn(start.metrics, name) || start.metrics[name] === equals) return 0;
  const coherent = ({ points }: DrainedTrajectory) => points.every(({ snapshot, tick }, i) =>
    tick === snapshot.tick && (i === 0 || tick > points[i - 1]!.tick) &&
    snapshot.seed === start.seed && snapshot.sceneId === start.sceneId && snapshot.phase === "playing" &&
    Object.hasOwn(snapshot.metrics, name));
  if (!coherent(control) || !coherent(active) ||
      control.points.some(p => p.snapshot.metrics[name] !== start.metrics[name]) ||
      !evaluateSameTickDifferential(control, active, control.points[0]?.snapshot ?? null,
        first, delivery, "generic-interactive").ok) return 0;

  // Every result sample must be strictly post-input, on consecutive alternate
  // ticks through the end of the recording, with both real idle neighbors.
  let count = 0;
  let previous = -1;
  for (const { tick, snapshot } of active.points) {
    if (snapshot.metrics[name] !== equals) {
      if (count) return 0;
      continue;
    }
    if (tick <= start.tick || idle.has(tick) || (count && tick !== previous + 2)) return 0;
    const left = idle.get(tick - 1), right = idle.get(tick + 1);
    if (!left || !right || describeInteractiveSnapshotDiff(left, right, "before", "after", true).length) return 0;
    previous = tick;
    count++;
  }
  return count >= 3 ? count : 0;
}

export async function assessExperienceResult(params: {
  probe: ExperienceProbe; result?: string | undefined; error?: string | undefined; deliveryTick?: number | undefined;
  control: DrainedTrajectory; active: DrainedTrajectory; before?: string | undefined; after?: string | undefined;
  priorControl?: DrainedTrajectory;
}): Promise<{ passed: boolean; message: string; response?: ReplayResponse }> {
  if (params.error || !params.result) return { passed: false, message: params.error ?? "The representative action did not finish" };
  if (!params.before || !params.after || params.deliveryTick === undefined) {
    return { passed: false, message: "A real input and two frames from the same playthrough are required" };
  }
  if (params.control.violations.length || params.active.violations.length || params.priorControl?.violations.length) {
    return { passed: false, message: "Invalid gameplay telemetry during representative replay" };
  }
  const last = params.active.points.at(-1);
  const delivery = last && "delivery" in last ? last.delivery as ResponseInput["delivery"] : undefined;
  const metric = params.probe.metric;
  let bracketed = 0;
  if (metric) {
    if (!gameplayMetric(metric.name)) return { passed: false, message: "Timing or audio amplitude cannot establish a gameplay response" };
    const idle = new Map(params.control.points.map(p => [p.tick, p.snapshot]));
    const afterInput = params.deliveryTick;
    // A regression retry may fill a gap, but must not replace contrary idle
    // evidence. Keep the two runs separate so no pair spans two contexts.
    const first = params.active.points[0]?.snapshot;
    if (params.priorControl?.points.some(({ tick, snapshot }, index, points) => {
      const retry = idle.get(tick);
      return tick !== snapshot.tick || (index > 0 && tick <= points[index - 1]!.tick) ||
        !first || snapshot.seed !== first.seed || snapshot.sceneId !== first.sceneId ||
        !Object.hasOwn(snapshot.metrics, metric.name) || snapshot.metrics[metric.name] === metric.equals ||
        (retry && describeInteractiveSnapshotDiff(snapshot, retry, "idle", "retry", true).length > 0);
    })) return { passed: false, message: "Independent idle runs conflict or already show the requested " + metric.name };
    const observed = params.active.points.some(p => {
      const control = idle.get(p.tick);
      return p.tick >= afterInput && control && control.seed === p.snapshot.seed && control.sceneId === p.snapshot.sceneId && p.snapshot.metrics[metric.name] === metric.equals &&
        Object.hasOwn(control.metrics, metric.name) && control.metrics[metric.name] !== metric.equals;
    });
    if (!observed && delivery?.tick === afterInput) {
      bracketed = sustainedResultBetweenIdleTicks(metric, { active: params.active, control: params.control, delivery }, idle);
    }
    if (!observed && !bracketed) return { passed: false, message: "Could not distinguish the requested " + metric.name + " result from an idle run at the same tick" };
  }
  try {
    const [before, after] = await Promise.all([params.before, params.after].map(async file => decodeStandardPngRgba(await readFile(file))));
    if (!before || !after || before.width !== after.width || before.height !== after.height ||
        before.channels !== after.channels || Buffer.from(before.pixels.buffer, before.pixels.byteOffset, before.pixels.byteLength).equals(after.pixels)) {
      return { passed: false, message: "The declared visible result has no comparable change in the two gameplay frames" };
    }
  } catch {
    return { passed: false, message: "Could not decode the representative-action frame pair" };
  }
  const response = delivery && delivery.tick === params.deliveryTick
    ? measureReplayResponse({ delivery, control: params.control, active: params.active }) : undefined;
  const message = bracketed ? `${params.result} • ${bracketed} sustained samples bracketed by stable idle ticks (±1)` : params.result;
  return { passed: true, message, ...(response ? { response } : {}) };
}
