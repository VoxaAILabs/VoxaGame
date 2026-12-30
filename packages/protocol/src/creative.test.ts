import { expect, it } from "vitest";
import { ExperienceProbeSchema, TerminalOutcomeProbeSpecSchema } from "./creative.js";

const tap = { type: "tap", at: { x: 0.5, y: 0.5 } };
const key = { type: "key", code: "Space" };
const wait = (lap: number, timeoutMs: number) => ({
  type: "wait", checkpoint: "Lap " + lap,
  until: { timeoutMs, condition: { operator: "gte", metric: "lap", value: lap } },
});
const terminal = (desktop: unknown[], mobile = [tap] as unknown[]) =>
  TerminalOutcomeProbeSpecSchema.safeParse({ outcome: "cleared", action: "Drive", expected: "Finish", desktop, mobile }).success;

it("allows named, measured terminal stages without expanding ordinary input paths", () => {
  const path = [tap, tap, wait(1, 8000), tap, tap, wait(2, 8000), tap, tap, wait(3, 8000), tap];
  expect(terminal(path, path)).toBe(true);
  expect(ExperienceProbeSchema.safeParse({ action: "Drive", expected: "Finish", desktop: path, mobile: [tap] }).success)
    .toBe(false);
  expect(ExperienceProbeSchema.shape.desktop.safeParse([key, wait(1, 150), key]).success).toBe(false);
  expect(terminal(Array(6).fill(key))).toBe(true);
  expect(terminal(Array(7).fill(key))).toBe(false);
  expect(terminal([tap, wait(1, 12000), tap, wait(2, 12000), tap])).toBe(true);
});

it("requires input per stage, device compatibility and bounded waits, stages and trace size", () => {
  const chord = { type: "chord", codes: ["KeyQ", "KeyW", "KeyE", "KeyR"] };
  for (const route of [
    [wait(1, 100), key], [key, wait(1, 100)], [key, wait(1, 100), wait(2, 100), key],
    [key, wait(1, 100), key, wait(1, 100), key],
    [key, wait(1, 100), key, wait(2, 100), key, wait(3, 100), key, wait(4, 100), key],
    [key, wait(1, 12001), key], [key, wait(1, 9000), key, wait(2, 9000), key, wait(3, 6001), key],
    [key, { type: "wait", until: wait(1, 9000).until }, wait(2, 5000), key],
    [...Array(6).fill(key), wait(1, 100), key], [...Array(5).fill(chord), wait(1, 100), chord, chord],
    [key, wait(1, 100), { type: "drag", from: tap.at, to: tap.at, cancel: true }],
  ]) expect(terminal(route), JSON.stringify(route)).toBe(false);
  expect(terminal([key], [tap, wait(1, 100), key])).toBe(false);
});
