// Shared PR runners have variable CPU and GPU availability. Dedicated runs stay strict.
export function isSharedPullRequest() {
  return process.env.CI === "true" && process.env.GITHUB_EVENT_NAME === "pull_request" &&
    process.env.PRESSMAKE_RUN_PERF_BENCHMARKS !== "1";
}

export function checkTimingTarget(label, elapsedMs, targetMs) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !Number.isFinite(targetMs) || targetMs <= 0) {
    throw new Error(`${label} invalid timing measurement (${elapsedMs} ms, target ${targetMs} ms)`);
  }
  if (elapsedMs < targetMs) return;
  const message = `${label} took ${elapsedMs.toFixed(3)} ms (target < ${targetMs} ms)`;
  if (!isSharedPullRequest()) throw new Error(message);
  console.warn(`::warning title=Performance target::${message}`);
}
