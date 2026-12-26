import type { ExperienceProbe, GameSnapshot } from "@pressmake/protocol";
import type { ReplayDriver } from "./experience-replay.js";

type BaseInput = ExperienceProbe["desktop"][number];
type ConditionalInput = Extract<BaseInput, { until?: unknown }>;
type ReplayUntil = NonNullable<ConditionalInput["until"]>;

type Playback = Pick<ReplayDriver, "readSnapshot" | "pause" | "signal" | "softwareRendering">;

// A compositor read may itself block. Bound it and remove cancellation
// listeners on every path, including a renderer which never responds.
export async function readWithin(driver: Playback, timeoutMs: number) {
  driver.signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remove: () => void = () => {};
  const interrupted = new Promise<undefined>((resolve, reject) => {
    timer = setTimeout(() => resolve(undefined), Math.max(1, timeoutMs));
    driver.signal?.addEventListener("abort", abort, { once: true });
    function abort() { reject(driver.signal?.reason); }
    remove = () => driver.signal?.removeEventListener("abort", abort);
  });
  try {
    return await Promise.race([driver.readSnapshot(), interrupted]);
  } finally {
    clearTimeout(timer);
    remove();
  }
}

// Slow software rendering can batch fixed simulation steps across paints.
// Only extend the wall window while BOTH tick and elapsedSec advance.
// Keep the declared gameplay budget and the unchanged zero-progress timeout.
// The independent wall cap also covers continually trickling telemetry.
async function* playback(
  driver: Playback, initial: GameSnapshot, timeoutMs: number, allowSlow: boolean, interval: number,
) {
  const started = performance.now();
  const origin = allowSlow && driver.softwareRendering ? initial.elapsedSec : undefined;
  // Reuse the runner's 65 s software idle ceiling. At most 16 wall
  // milliseconds per simulated millisecond, including readback overhead.
  const wallLimit = origin === undefined ? timeoutMs : Math.min(65_000, timeoutMs * 16);
  let tick = initial.tick;
  let seconds = origin;
  let advancedAt = 0;
  let paused = 0;
  for (;;) {
    const wallBefore = Math.max(paused, performance.now() - started);
    // A single read may overlap a blocking GPU submission. Only an actual
    // later sample can earn more playback time, never a timed-out read.
    const state = await readWithin(driver, wallLimit - wallBefore);
    const wall = Math.max(paused, performance.now() - started);
    if (state === undefined || wall > wallLimit) return;
    if (state && state.seed !== initial.seed) throw new Error("Replay switched to a different game run");
    let remaining = timeoutMs - wall;
    if (origin !== undefined && seconds !== undefined && state?.sceneId === initial.sceneId) {
      const elapsed = state.elapsedSec;
      if (elapsed !== undefined && state.tick >= tick && elapsed >= seconds) {
        if (state.tick > tick && elapsed > seconds) {
          tick = state.tick;
          seconds = elapsed;
          advancedAt = wall;
        }
        remaining = Math.min(wallLimit - wall, timeoutMs - (wall - advancedAt), timeoutMs - (seconds - origin) * 1000);
      }
    }
    if (remaining < 0) return;
    yield state;
    const delay = Math.min(interval, remaining);
    if (delay < 1) return;
    await driver.pause(delay);
    paused += delay;
  }
}

/** Keep the paired idle observation long enough to compare actual ticks. */
export async function observeIdlePlayback(
  driver: Playback, initial: GameSnapshot, durationMs: number, reached?: (tick: number) => boolean,
) {
  if (!driver.softwareRendering || initial.elapsedSec === undefined) return driver.pause(durationMs);
  for await (const state of playback(driver, initial, durationMs, true, 200)) {
    if (!state || state.phase !== "playing" || reached?.(state.tick)) break;
  }
}

export async function waitForReplayCondition(
  until: ReplayUntil,
  driver: Playback,
  initial: GameSnapshot,
  afterInputTick?: number,
): Promise<GameSnapshot> {
  const { condition, timeoutMs } = until;
  for await (const state of playback(driver, initial, timeoutMs, afterInputTick !== undefined, 50)) {
    if (state && (afterInputTick === undefined || state.tick > afterInputTick)) {
      if (condition.operator === "phase") {
        if (state.phase === condition.value) return state;
      } else if (Object.hasOwn(state.metrics, condition.metric)) {
        const actual = state.metrics[condition.metric];
        if (condition.operator === "eq" && actual === condition.value) return state;
        if (typeof actual === "number" && (condition.operator === "gte" ? actual >= condition.value :
          condition.operator === "lte" && actual <= condition.value)) return state;
      }
    }
  }
  throw new Error("Replay condition timed out after " + timeoutMs + " ms: " + JSON.stringify(condition));
}
