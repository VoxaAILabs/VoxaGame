export declare const PERF_BENCHMARK_ENV_VAR: "PRESSMAKE_RUN_PERF_BENCHMARKS";

export interface TimingTargetOptions {
  label: string;
  actualMs: number;
  thresholdMs: number;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  warn?: ((message: string) => void) | undefined;
}

export interface TimingTargetResult {
  ok: boolean;
  warned: boolean;
  strict: boolean;
  actualMs: number;
  thresholdMs: number;
}

export declare function isStrictPerfBenchmarkMode(
  env?: Readonly<Record<string, string | undefined>> | undefined,
): boolean;

export declare function assertTimingTarget(options: TimingTargetOptions): TimingTargetResult;
