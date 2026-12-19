import type { ExperienceProbe, GameSnapshot } from "@pressmake/protocol";
import type { ReplayDriver } from "./experience-replay.js";

type BaseInput = ExperienceProbe["desktop"][number];
type ConditionalInput = Extract<BaseInput, { until?: unknown }>;
type ReplayUntil = NonNullable<ConditionalInput["until"]>;

export async function waitForReplayCondition(
  until: ReplayUntil,
  driver: Pick<ReplayDriver, "readSnapshot" | "pause" | "signal">,
  initial: GameSnapshot,
  afterInputTick?: number,
): Promise<GameSnapshot> {
  const { condition, timeoutMs } = until;
  const deadline = performance.now() + timeoutMs;
  for (let elapsed = 0; ; ) {
    driver.signal?.throwIfAborted();
    const state = await driver.readSnapshot();
    if (state && state.seed !== initial.seed) throw new Error("Replay switched to a different game run");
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
    const delay = Math.min(50, timeoutMs - elapsed, deadline - performance.now());
    if (delay <= 0) break;
    await driver.pause(delay);
    elapsed += delay;
  }
  throw new Error("Replay condition timed out after " + timeoutMs + " ms: " + JSON.stringify(condition));
}
