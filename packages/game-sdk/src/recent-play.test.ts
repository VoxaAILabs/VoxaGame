import { expect, it } from "vitest";
import { createStageRetry, handleStageRetry, RecentPlay } from "./recent-play.js";

it("restores the same input and checkpoint after level changes, without recording replays", () => {
  const tape = new RecentPlay<{ steps: number[] }, { dx: number }>(60);
  let state = { steps: [] as number[] };
  const control = { dx: 0 };
  for (let i = 0; i < 221; i++) {
    control.dx = i + 1;
    state.steps.push(tape.next(state, control, true).dx);
  }
  const original = [...state.steps], take = tape.take;
  for (const factor of [2, 1]) {
    state = tape.retry()!;
    expect(state.steps.length).toBe(60);
    const prefix = state.steps.length;
    for (let i = prefix; i < original.length; i++) {
      const replay = tape.next(state, { dx: 0 }, false);
      state.steps.push(factor * replay.dx);
      replay.dx = 0;
    }
    expect(state.steps).toEqual(original.map((x, i) => i < prefix ? x : factor * x));
    expect(tape.take).toBe(take);
    for (let i = 0; i < 90; i++) tape.next(state, { dx: 0 }, false);
  }
  tape.retry();
  expect(tape.next(state, { dx: 37 }, true).dx).toBe(37);
  expect(tape.playing).toBe(false);
  expect(tape.take).not.toBe(take);
});

it("keeps the last gesture after thinking time and distinguishes a guided demonstration", () => {
  const tape = new RecentPlay<number, number>(60);
  expect(tape.retry()).toBeNull();
  expect(tape.retry({ initial: () => 12, inputs: [3] })).toBe(12);
  expect(tape.next(12, 0, false)).toBe(3);
  expect(tape.next(15, 0, false)).toBe(0);
  expect(tape.hasInput).toBe(false);
  tape.next(15, 1, true);
  for (let i = 0; i < 400; i++) tape.next(16, 0, false);
  expect(tape.retry()).toBe(15);
  expect(tape.next(15, 0, false)).toBe(1);
});

it("never transports input or game state and rejects stale revisions, scenes and takes", () => {
  const log: unknown[] = [];
  const retry = createStageRetry<{ x: number; private: string }, number>(60, state => log.push(state.x));
  const state = { x: 42, private: "inside the game" };
  retry.next(state, 73, true);
  expect(retry.take()).toBe(0);
  retry.connect(true);
  retry.next(state, 73, true);
  state.x = 99;
  const msg = { type: "pm:bridge:retry_recent", reqId: "replay", sceneId: "roof", seed: 1, take: retry.take(), appliedRevision: 4 };
  const status = { sceneId: "roof", seed: 1, phase: "playing" };
  let answer: unknown;
  const port = { postMessage(m: unknown) { answer = m; } };
  const run = (edit = {}, projection = status) => handleStageRetry({ ...msg, ...edit }, port, retry, projection, 4);
  for (const edit of [{ sceneId: "river" }, { seed: 2 }, { appliedRevision: 3 }, { take: 0 }]) {
    expect(run(edit)).toBe(true);
    expect(answer).toMatchObject({ ok: false });
  }
  run({}, { ...status, phase: "paused" });
  expect(log).toEqual([]);
  run();
  expect(log).toEqual([42]);
  expect(answer).toEqual({ type: "pm:bridge:recent_retried", reqId: "replay", take: msg.take, ok: true });
  retry.connect(false);
  retry.connect(true);
  retry.next(state, 1, true);
  run();
  expect(log).toEqual([42]);
  expect(answer).toMatchObject({ ok: false });
});
