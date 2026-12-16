/**
 * Diagnostic-by-default timing target checks for regular CI and local test runs.
 *
 * Invalid measurements always fail hard. Exceeding a target threshold only fails
 * when PRESSMAKE_RUN_PERF_BENCHMARKS=1 is explicitly enabled; otherwise a
 * structured diagnostic warning is emitted without blocking functional CI gates.
 */

export const PERF_BENCHMARK_ENV_VAR = "PRESSMAKE_RUN_PERF_BENCHMARKS";

/**
 * Returns true only when strict performance benchmark gating is explicitly enabled.
 *
 * @param {Readonly<Record<string, string | undefined>>} [env]
 * @returns {boolean}
 */
export function isStrictPerfBenchmarkMode(env = process.env) {
  return env?.[PERF_BENCHMARK_ENV_VAR] === "1";
}

/**
 * Validates a measured duration against a reference timing target.
 *
 * - Non-finite or negative `actualMs`, non-finite or `<= 0` `thresholdMs`, or non-number inputs always throw.
 * - `actualMs >= thresholdMs` counts as exceeding the target (matching strict `<` semantics).
 * - Exceeded targets throw only when `env.PRESSMAKE_RUN_PERF_BENCHMARKS === "1"`.
 * - In all regular runs (CI `pull_request`, `push`, `workflow_dispatch`, `schedule`, and regular local runs),
 *   exceeded targets emit a structured diagnostic warning via `warn(...)` and return
 *   `{ ok: false, warned: true, strict: false, actualMs, thresholdMs }`.
 *
 * @param {{
 *   label: string;
 *   actualMs: number;
 *   thresholdMs: number;
 *   env?: Readonly<Record<string, string | undefined>> | undefined;
 *   warn?: ((message: string) => void) | undefined;
 * }} options
 * @returns {{
 *   ok: boolean;
 *   warned: boolean;
 *   strict: boolean;
 *   actualMs: number;
 *   thresholdMs: number;
 * }}
 */
export function assertTimingTarget(options) {
  if (!options || typeof options !== "object") {
    throw new Error("assertTimingTarget requires an options object");
  }

  const {
    label,
    actualMs,
    thresholdMs,
    env = process.env,
    warn = console.warn,
  } = options;

  if (typeof label !== "string" || label.trim().length === 0) {
    throw new Error("assertTimingTarget requires a non-empty string label");
  }
  if (typeof warn !== "function") {
    throw new Error(`${label}: assertTimingTarget warn handler must be a function`);
  }
  if (
    typeof actualMs !== "number" ||
    !Number.isFinite(actualMs) ||
    actualMs < 0 ||
    typeof thresholdMs !== "number" ||
    !Number.isFinite(thresholdMs) ||
    thresholdMs <= 0
  ) {
    throw new Error(
      `${label}: invalid timing measurement (actualMs=${String(actualMs)}, thresholdMs=${String(thresholdMs)})`,
    );
  }

  const normalizedActualMs = Object.is(actualMs, -0) ? 0 : actualMs;
  const strict = isStrictPerfBenchmarkMode(env);

  if (normalizedActualMs < thresholdMs) {
    return {
      ok: true,
      warned: false,
      strict,
      actualMs: normalizedActualMs,
      thresholdMs,
    };
  }

  const summary = `${label} took ${normalizedActualMs.toFixed(3)} ms (target < ${thresholdMs} ms)`;
  if (strict) {
    throw new Error(`${summary} [strict: ${PERF_BENCHMARK_ENV_VAR}=1]`);
  }

  const isCi = env?.CI === "true" || env?.GITHUB_ACTIONS === "true";
  const eventTag = env?.GITHUB_EVENT_NAME ? ` event=${env.GITHUB_EVENT_NAME}` : "";
  const prefix = isCi ? "::warning title=Performance target::" : "[timing-warning] ";
  warn(
    `${prefix}${summary} [diagnostic only${eventTag}; set ${PERF_BENCHMARK_ENV_VAR}=1 to enforce strictly]`,
  );

  return {
    ok: false,
    warned: true,
    strict: false,
    actualMs: normalizedActualMs,
    thresholdMs,
  };
}
