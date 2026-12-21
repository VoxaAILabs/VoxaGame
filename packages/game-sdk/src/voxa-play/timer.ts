/** Single outstanding HUD deadline, measured in foreground milliseconds. */
export function createPausableTimer() {
  let timer: number | undefined;
  let callback: (() => void) | undefined;
  let remaining = 0;
  let started = 0;
  let paused = false;
  function cancel() {
    window.clearTimeout(timer);
    timer = undefined;
    callback = undefined;
  }
  function arm() {
    if (paused || !callback) return;
    started = performance.now();
    timer = window.setTimeout(() => {
      const run = callback;
      timer = callback = undefined;
      run?.();
    }, remaining);
  }
  return {
    cancel,
    schedule(run: () => void, ms: number) {
      cancel();
      callback = run;
      remaining = ms;
      arm();
    },
    pause() {
      if (paused) return;
      paused = true;
      if (timer === undefined) return;
      remaining = Math.max(0, remaining - (performance.now() - started));
      window.clearTimeout(timer);
      timer = undefined;
    },
    resume() {
      if (!paused) return;
      paused = false;
      arm();
    },
  };
}
