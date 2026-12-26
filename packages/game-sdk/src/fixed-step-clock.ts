/**
 * Consume real frame timestamps in fixed simulation steps. Run the simulation
 * for each returned step and render once with the remaining interpolation time.
 * Reset when the game is suspended or restarted.
 */
export function createFixedStepClock(stepSeconds: number, maxSteps: number) {
  if (!Number.isFinite(stepSeconds) || stepSeconds <= 0 || !Number.isSafeInteger(maxSteps) || maxSteps <= 0) {
    throw new RangeError("Expected a positive timestep and step limit");
  }
  let lastMs: number | undefined;
  let remainder = 0;
  return {
    reset() {
      lastMs = undefined;
      remainder = 0;
    },
    advance(nowMs: number) {
      if (!Number.isFinite(nowMs)) throw new RangeError("Expected a finite frame timestamp");
      // A queued rAF timestamp can predate completion of an expensive first
      // draw. Never mix it with a performance.now() reading made at boot.
      const elapsed = lastMs === undefined ? 0 : Math.max(0, (nowMs - lastMs) / 1000);
      lastMs = Math.max(lastMs ?? nowMs, nowMs);
      const available = remainder + Math.min(elapsed, maxSteps * stepSeconds);
      const steps = Math.min(maxSteps, Math.floor(available / stepSeconds));
      remainder = Math.max(0, available - steps * stepSeconds);
      return { elapsed, steps, remainder };
    },
  };
}
