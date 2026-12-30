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
import { canonicalJson, GameSnapshotSchema, gesturePlan, replayPixel, replayPosition, replayTiming, type GesturePlan } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  describeInteractiveSnapshotDiff, isClockMetricKey, isFrameTimingKey, isNonDeterministicAudioAmplitudeKey,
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
  /** Only reached after every control and wait finished, before judging the outcome. */
  onOutcome?: (before: GameSnapshot, after: GameSnapshot) => void;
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

type Pixel = { x: number; y: number };
type Contact = { from: Pixel; to: Pixel };

async function locate(point: Point, view: ViewportPreset, driver: Pick<ReplayDriver, "evaluate">) {
  if ("x" in point) return replayPixel(point, view);
  const target = await driver.evaluate(`(() => {
    const id = ${JSON.stringify(point.target)};
    const names = ["data-pm-action", "data-pm-gesture-zone", "data-pm-control", "data-voxa-action"];
    const elements = Array.from(document.querySelectorAll(names.map(name => "[" + name + "]").join(",")))
      .filter(el => names.some(name => el.getAttribute(name) === id) &&
        el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
    if (elements.length > 1) return null;
    const element = elements[0];
    if (element) {
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return rect.width && rect.height && element.contains(hit) &&
        !hit.closest(":disabled,[aria-disabled=true],[inert]") ? { x, y } : null;
    }
    const zones = ${inPageGestureZones}.filter(entry => entry.id === id || entry.actionIds?.includes(id));
    if (zones.length !== 1) return null;
    const [left, top, width, height] = zones[0].rectCss;
    const x = left + width / 2, y = top + height / 2;
    const hit = document.elementFromPoint(x, y);
    return width >= 44 && height >= 44 && hit?.closest("canvas, [data-pm-gesture-surface], [data-pm-gesture-zone]") &&
      !hit.closest(":disabled,[aria-disabled=true],[inert]") ? { x, y } : null;
  })()`);
  if (typeof target !== "object" || !target || !("x" in target) || !("y" in target) ||
      typeof target.x !== "number" || typeof target.y !== "number" ||
      !(target.x >= 0 && target.x < view.width && target.y >= 0 && target.y < view.height)) {
    throw new Error("Cannot reach visible data-pm-action=" + point.target + " on " + view.id);
  }
  return { x: target.x, y: target.y };
}

type Delivery = { code: string } | {
  contacts: Contact[]; moving: boolean; release: "touchCancel" | "touchEnd" | "mouseReleased";
};

// Serialized host code. Retain element identities across the gesture, including
// implicit touch capture where the pointerup target remains the source element.
function observeDelivery(token: string, expected: Delivery) {
  const focused = () => document.hasFocus() && document.visibilityState === "visible";
  if (!focused() || ("code" in expected &&
      document.activeElement?.matches("input,textarea,select,[contenteditable=true]"))) throw Error("Lost replay focus");
  const hit = ({ x, y }: Pixel) => {
    // Match locate() and release. At fractional text boundaries Chromium's
    // paint stack can start with the button while the pointer hits its label.
    const el = document.elementFromPoint(x, y);
    const controls = "button,[role=button],canvas,[data-pm-action],[data-pm-control],[data-pm-gesture-zone],[data-voxa-action]";
    if (!el || el.closest(":disabled,[aria-disabled=true],[inert]") ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
        (!el.closest(controls) && document.elementsFromPoint(x, y).some(other => other.matches(controls)))) {
      throw Error("Blocked replay target");
    }
    return el;
  };
  const contacts = "contacts" in expected ? expected.contacts.map(({ from, to }) =>
    ({ from, to, source: hit(from), end: hit(to), id: -1, moved: false, released: false })) : [];
  const near = (e: PointerEvent, p: Pixel) => Math.abs(e.clientX - p.x) <= 1 && Math.abs(e.clientY - p.y) <= 1;
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let valid = true, down = false, up = false;
  // Capture sees non-bubbling blur from buttons that clear their own focus.
  window.addEventListener("blur", e => { if (e.target === window) valid = false; }, options);
  document.addEventListener("visibilitychange", () => { if (!focused()) valid = false; }, options);
  if ("code" in expected) {
    window.addEventListener("keydown", e => {
      if (!e.isTrusted || e.repeat) return;
      valid &&= !down && e.code === expected.code;
      down = true;
    }, options);
    window.addEventListener("keyup", e => {
      if (!e.isTrusted) return;
      valid &&= down && !up && e.code === expected.code;
      up = true;
    }, options);
  } else {
    const kind = expected.release === "mouseReleased" ? "mouse" : "touch";
    window.addEventListener("pointerdown", e => {
      if (!e.isTrusted) return;
      const contact = contacts.find(c => c.id < 0 && near(e, c.from));
      if (!contact || e.pointerType !== kind || e.target !== contact.source) valid = false;
      else contact.id = e.pointerId;
    }, options);
    window.addEventListener("pointermove", e => {
      if (!e.isTrusted) return;
      const contact = contacts.find(c => c.id === e.pointerId);
      if (contact && near(e, contact.to)) contact.moved = true;
    }, options);
    const finish = (e: PointerEvent) => {
      if (!e.isTrusted) return;
      const contact = contacts.find(c => c.id === e.pointerId);
      const cancel = expected.release === "touchCancel";
      if (!contact || contact.released || (e.target !== contact.source && e.target !== contact.end) ||
          (e.type === "pointercancel") !== cancel ||
          (!cancel && !near(e, contact.to)) || (expected.moving && !contact.moved)) {
        valid = false;
        return;
      }
      contact.released = document.elementFromPoint(contact.to.x, contact.to.y) === contact.end &&
        !contact.end.closest(":disabled,[aria-disabled=true],[inert]");
    };
    window.addEventListener("pointerup", finish, options);
    window.addEventListener("pointercancel", finish, options);
  }
  Object.defineProperty(window, token, { configurable: true, value: () => {
    controller.abort();
    Reflect.deleteProperty(window, token);
    if (!valid || !focused() || !("code" in expected ? up : contacts.every(c => c.released)))
      throw Error("Missing trusted input or release on the intended target");
  } });
}

async function verifyDelivery(driver: ReplayDriver, expected: Delivery, dispatch: () => Promise<void>) {
  const token = JSON.stringify(crypto.randomUUID());
  await driver.evaluate(`(${observeDelivery})(${token},${JSON.stringify(expected)})`);
  const finish = () => driver.evaluate(`window[${token}]()`);
  try {
    await dispatch();
  } catch (error) {
    await finish().catch(() => {});
    throw error;
  }
  await finish();
}

async function dispatchPointer(plan: Extract<GesturePlan, { kind: "pointer" }>, view: ViewportPreset, driver: ReplayDriver,
  trace: InputTraceStep[], start: GameSnapshot) {
  const contacts: Contact[] = [];
  for (const { from, to } of plan.contacts) {
    const origin = await locate(from, view, driver);
    contacts.push({ from: origin, to: from === to ? origin : await locate(to, view, driver) });
  }
  const { release, segments } = plan;
  if (!view.hasTouch && (release === "touchCancel" || plan.pinch)) throw Error("Touch viewport required");
  if (contacts.length === 2) {
    const distance = (edge: keyof Contact) => Math.hypot(contacts[0]![edge].x - contacts[1]![edge].x,
      contacts[0]![edge].y - contacts[1]![edge].y);
    if (distance("from") < 2 || (plan.pinch && Math.abs(distance("to") - distance("from")) < 16))
      throw Error("Indistinguishable contacts or pinch spans");
  }
  for (const { from, to } of contacts) {
    const xy = { tick: start.tick, xRatio: from.x / view.width, yRatio: from.y / view.height };
    trace.push(segments.length ? { ...xy, action: "pointer_drag", toXRatio: to.x / view.width, toYRatio: to.y / view.height }
      : { ...xy, action: "pointer_tap" });
  }
  const send = (fraction: number) => {
    const points = contacts.map(({ from, to }, i) => ({ ...replayPosition(from, to, fraction), id: i + 1 }));
    if (release !== "mouseReleased") return driver.send("Input.dispatchTouchEvent", {
      type: fraction ? "touchMove" : "touchStart", touchPoints: points,
    });
    const { x, y } = points[0]!;
    return driver.send("Input.dispatchMouseEvent", {
      type: fraction ? "mouseMoved" : "mousePressed", x, y, button: "left", buttons: 1, clickCount: fraction ? 0 : 1,
    });
  };
  await verifyDelivery(driver, { contacts, moving: !!segments.length, release }, async () => {
    try {
      await send(0);
      for (const { fraction, delayMs } of segments) {
        driver.signal?.throwIfAborted();
        await send(fraction);
        await driver.pause(delayMs);
      }
      if (plan.until) await waitForReplayCondition(plan.until, driver, start, start.tick, !!segments.length);
      else if (plan.holdMs) await driver.pause(plan.holdMs);
    } finally {
      if (release === "mouseReleased") await driver.send("Input.dispatchMouseEvent", {
        type: release, ...contacts[0]!.to, button: "left", buttons: 0, clickCount: 1,
      });
      else await driver.send("Input.dispatchTouchEvent", { type: release, touchPoints: [] });
    }
  });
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
  let atInput: GameSnapshot | undefined;
  for (const [index, step] of sequence.entries()) {
    driver.signal?.throwIfAborted();
    await driver.beforeStep?.(index);
    const plan = gesturePlan(step, view.hasTouch);
    const stepStart = await driver.readSnapshot();
    if (!stepStart || stepStart.seed !== before.seed) throw new Error("Replay switched to a different game run");
    if (plan.kind !== "wait") atInput ??= stepStart;
    if (plan.kind === "wait") {
      await waitForReplayCondition(plan.until, driver, before);
    } else if (plan.kind === "pointer") {
      await dispatchPointer(plan, view, driver, trace, stepStart);
    } else {
      const { input } = plan;
      const dispatch = async () => {
        const { scope, pointAt } = replayControls(driver, view, stepStart.tick, trace, input.type === "key");
        try {
          if (input.type === "chord" && (input.downMs || input.upMs)) {
            await runTimedInput(scope, input, pointAt, ms => driver.pause(ms), () => {});
          } else {
            if (input.type === "chord" && input.at) scope.aim(pointAt(input.at.x, input.at.y));
            await scope.keys.press(input.type === "key" ? [input.code] : input.codes, scope.signal);
            if (plan.until) await waitForReplayCondition(plan.until, driver, stepStart, stepStart.tick);
            else await driver.pause(plan.holdMs);
          }
        } finally {
          await scope.finish();
        }
      };
      if (input.type === "key") await verifyDelivery(driver, { code: input.code }, dispatch);
      else await dispatch();
    }
    await driver.pause(replayTiming.intervalMs);
  }
  await driver.pause(probe.settleMs ?? replayTiming.settleMs);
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
  if (atInput) driver.onOutcome?.(atInput, after);
  const metric = probe.metric;
  const preexisting = metric && (before.metrics[metric.name] === metric.equals || atInput?.metrics[metric.name] === metric.equals);
  const failure = (detail: string) => preexisting ? new Error("No input-driven transition. " + detail)
    : Object.assign(new Error(detail), { code: "REPLAY_MISMATCH" });
  if (probe.metric) {
    const { name, equals } = probe.metric;
    if (!atInput || !gameplayMetric(name) || ![before, atInput, after].every(state =>
      Object.hasOwn(state.metrics, name) && typeof state.metrics[name] === typeof equals)) {
      throw new Error("Need a gameplay metric before and after input: " + name);
    }
  }
  if (probe.finalState) {
    const { name, equals } = probe.finalState;
    if (!probe.metric || !gameplayMetric(name) || !Object.hasOwn(after.metrics, name) ||
        typeof after.metrics[name] !== typeof equals) throw new Error("A gameplay metric is required");
    if (after.metrics[name] !== equals) {
      throw failure(name + " final state " + JSON.stringify(after.metrics[name]) + "; required " + JSON.stringify(equals));
    }
  }
  if (probe.metric) {
    const { name, equals } = probe.metric;
    if (preexisting || after.metrics[name] !== equals) {
      throw failure(name + " transitioned " + JSON.stringify(before.metrics[name]) + " → " +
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

export async function assessExperienceResult(params: {
  probe: ExperienceProbe; result?: string | undefined; error?: string | undefined; deliveryTick?: number | undefined;
  control: DrainedTrajectory; active: DrainedTrajectory; before?: string | undefined; after?: string | undefined;
  priorControl?: DrainedTrajectory;
  /** Request at most one independent idle pass, only for a missing target sample. */
  onMissingControl?: (tick: number) => void;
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
  if (metric) {
    if (!gameplayMetric(metric.name)) return { passed: false, message: "Timing or audio amplitude cannot establish a gameplay response" };
    const idle = new Map(params.control.points.map(p => [p.tick, p.snapshot]));
    const afterInput = params.deliveryTick;
    // Keep independent observations. A retry cannot erase a prior counterexample.
    const first = params.active.points[0]?.snapshot;
    if (params.priorControl) {
      const invalid = ({ points }: DrainedTrajectory) => points.some(({ tick, snapshot }, index) =>
        tick !== snapshot.tick || (index > 0 && tick <= points[index - 1]!.tick) ||
        !first || snapshot.seed !== first.seed || snapshot.sceneId !== first.sceneId ||
        !Object.hasOwn(snapshot.metrics, metric.name) || snapshot.metrics[metric.name] === metric.equals);
      const differs = params.priorControl.points.some(({ tick, snapshot }) => {
        const retry = idle.get(tick);
        return retry && describeInteractiveSnapshotDiff(snapshot, retry, "idle", "retry", true).length > 0;
      });
      if (invalid(params.priorControl) || invalid(params.control) || differs)
        return { passed: false, message: "Independent idle runs conflict or already show the requested " + metric.name };
    }
    let missing: number | undefined;
    const observed = params.active.points.some(({ tick, snapshot }) => {
      if (tick < afterInput || snapshot.metrics[metric.name] !== metric.equals) return false;
      const control = idle.get(tick);
      if (!control) { missing = tick; return false; }
      return control.seed === snapshot.seed && control.sceneId === snapshot.sceneId &&
        Object.hasOwn(control.metrics, metric.name) && control.metrics[metric.name] !== metric.equals;
    });
    if (!observed) {
      // Both neighbors can be identical while the result toggles on every simulation
      // step. Only an actual idle sample at the same tick can distinguish that case.
      if (missing !== undefined && !params.control.points.some(({ snapshot }) => snapshot.metrics[metric.name] === metric.equals)) {
        if (!params.priorControl) params.onMissingControl?.(missing);
        return { passed: false, message: "Insufficient same-tick idle evidence for " + metric.name };
      }
      return { passed: false, message: "Could not distinguish the requested " + metric.name + " result from an idle run at the same tick" };
    }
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
  return { passed: true, message: params.result, ...(response ? { response } : {}) };
}
