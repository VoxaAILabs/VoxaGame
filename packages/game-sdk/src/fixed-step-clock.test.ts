import { describe, expect, it } from "vitest";
import { createFixedStepClock } from "./fixed-step-clock.js";

describe("fixed-step frame clock", () => {
  it("starts without loading debt, ignores stale stamps and clears fractional time on reset", () => {
    const clock = createFixedStepClock(1 / 60, 15);
    expect(clock.advance(9330)).toEqual({ elapsed: 0, steps: 0, remainder: 0 });
    expect(clock.advance(1984).steps).toBe(0);
    expect(clock.advance(9339).steps).toBe(0);
    expect(clock.advance(9347).steps).toBe(1);
    clock.advance(9358);
    clock.reset();
    expect(clock.advance(19_000)).toEqual({ elapsed: 0, steps: 0, remainder: 0 });
    expect(clock.advance(19_010).steps).toBe(0);
  });

  it("reports genuine frame time independently of the catch-up limit", () => {
    const clock = createFixedStepClock(1 / 60, 15);
    clock.advance(100);
    const stalled = clock.advance(2500);
    expect(stalled.elapsed).toBe(2.4);
    expect(stalled.steps).toBe(15);
    expect(clock.advance(2500).steps).toBe(0);
    expect(clock.advance(2517).steps).toBe(1);
    expect(() => clock.advance(NaN)).toThrow(/finite/);
    expect(() => createFixedStepClock(0, 5)).toThrow();
    expect(() => createFixedStepClock(1 / 60, Infinity)).toThrow();
  });

  it.each([30, 60, 120, 144])("preserves one second of motion at %i Hz", hz => {
    const clock = createFixedStepClock(1 / 60, 15);
    let steps = 0;
    for (let i = 0; i <= hz; i++) {
      const frame = clock.advance(i * 1000 / hz);
      steps += frame.steps;
      expect(frame.remainder).toBeGreaterThanOrEqual(0);
      expect(frame.remainder).toBeLessThan(1 / 60);
      expect(steps / 60 + frame.remainder).toBeCloseTo(i / hz, 10);
    }
    expect(clock.advance(1001).steps + steps).toBe(60);
  });
});
