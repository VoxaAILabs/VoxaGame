import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PERF_BENCHMARK_ENV_VAR,
  assertTimingTarget,
  isStrictPerfBenchmarkMode,
} from "./test-timing.mjs";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("test-timing diagnostic helper", () => {
  it("passes without warning or throwing when actualMs is strictly below thresholdMs in regular and benchmark modes", () => {
    const warn = vi.fn();

    const regularZero = assertTimingTarget({
      label: "Offline routing (instant)",
      actualMs: 0,
      thresholdMs: 25,
      env: {},
      warn,
    });
    expect(regularZero).toEqual({
      ok: true,
      warned: false,
      strict: false,
      actualMs: 0,
      thresholdMs: 25,
    });

    const regularBelow = assertTimingTarget({
      label: "Offline routing (fast)",
      actualMs: 24.999,
      thresholdMs: 25,
      env: { CI: "true", GITHUB_EVENT_NAME: "push" },
      warn,
    });
    expect(regularBelow).toEqual({
      ok: true,
      warned: false,
      strict: false,
      actualMs: 24.999,
      thresholdMs: 25,
    });

    const strictBelow = assertTimingTarget({
      label: "Offline environment compile",
      actualMs: 1499.5,
      thresholdMs: 1500,
      env: { [PERF_BENCHMARK_ENV_VAR]: "1" },
      warn,
    });
    expect(strictBelow).toEqual({
      ok: true,
      warned: false,
      strict: true,
      actualMs: 1499.5,
      thresholdMs: 1500,
    });

    expect(warn).not.toHaveBeenCalled();
  });

  it("treats actualMs equal to thresholdMs as exceeding the target", () => {
    const warn = vi.fn();
    const regularEqual = assertTimingTarget({
      label: "Routing boundary",
      actualMs: 25,
      thresholdMs: 25,
      env: { CI: "true", GITHUB_EVENT_NAME: "pull_request" },
      warn,
    });

    expect(regularEqual).toEqual({
      ok: false,
      warned: true,
      strict: false,
      actualMs: 25,
      thresholdMs: 25,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Routing boundary took 25.000 ms (target < 25 ms)"),
    );

    expect(() =>
      assertTimingTarget({
        label: "Routing boundary",
        actualMs: 25,
        thresholdMs: 25,
        env: { [PERF_BENCHMARK_ENV_VAR]: "1" },
        warn,
      }),
    ).toThrow(/Routing boundary took 25\.000 ms \(target < 25 ms\)/);
  });

  it.each([
    { name: "regular local", env: {} },
    { name: "CI pull_request", env: { CI: "true", GITHUB_EVENT_NAME: "pull_request" } },
    { name: "CI push", env: { CI: "true", GITHUB_EVENT_NAME: "push" } },
    { name: "CI workflow_dispatch", env: { CI: "true", GITHUB_EVENT_NAME: "workflow_dispatch" } },
    { name: "strict benchmark", env: { [PERF_BENCHMARK_ENV_VAR]: "1" } },
  ])("always throws on invalid timing values in $name mode", ({ env }) => {
    const warn = vi.fn();
    const invalidActualValues: unknown[] = [NaN, Infinity, -Infinity, -1, -0.001, "10", null, undefined];
    for (const actualMs of invalidActualValues) {
      expect(() =>
        assertTimingTarget({
          label: "Invalid actual",
          actualMs: actualMs as number,
          thresholdMs: 25,
          env,
          warn,
        }),
      ).toThrow(/invalid timing measurement/i);
    }

    const invalidThresholdValues: unknown[] = [0, -1, -25, NaN, Infinity, -Infinity, "25", null, undefined];
    for (const thresholdMs of invalidThresholdValues) {
      expect(() =>
        assertTimingTarget({
          label: "Invalid threshold",
          actualMs: 5,
          thresholdMs: thresholdMs as number,
          env,
          warn,
        }),
      ).toThrow(/invalid timing measurement/i);
    }

    expect(() =>
      assertTimingTarget({
        label: "   ",
        actualMs: 5,
        thresholdMs: 25,
        env,
        warn,
      }),
    ).toThrow(/non-empty string label/i);

    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    { name: "CI pull_request", env: { CI: "true", GITHUB_EVENT_NAME: "pull_request" }, expectCiPrefix: true },
    { name: "CI push", env: { CI: "true", GITHUB_EVENT_NAME: "push" }, expectCiPrefix: true },
    { name: "CI workflow_dispatch", env: { CI: "true", GITHUB_EVENT_NAME: "workflow_dispatch" }, expectCiPrefix: true },
    { name: "CI schedule", env: { CI: "true", GITHUB_EVENT_NAME: "schedule" }, expectCiPrefix: true },
    { name: "regular local (CI unset)", env: {}, expectCiPrefix: false },
    { name: "regular local (CI=false)", env: { CI: "false", [PERF_BENCHMARK_ENV_VAR]: "0" }, expectCiPrefix: false },
  ])(
    "emits a structured diagnostic warning without throwing when exceeded in $name mode",
    ({ env, expectCiPrefix }) => {
      const warn = vi.fn();
      const result = assertTimingTarget({
        label: "Start click to playing",
        actualMs: 4046.887,
        thresholdMs: 3000,
        env,
        warn,
      });

      expect(result).toEqual({
        ok: false,
        warned: true,
        strict: false,
        actualMs: 4046.887,
        thresholdMs: 3000,
      });
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]?.[0] ?? "");
      expect(message).toContain("Start click to playing");
      expect(message).toContain("4046.887 ms");
      expect(message).toContain("target < 3000 ms");
      expect(message).toContain(`${PERF_BENCHMARK_ENV_VAR}=1`);
      if (expectCiPrefix) {
        expect(message).toContain("::warning title=Performance target::");
      } else {
        expect(message).toContain("[timing-warning]");
      }
    },
  );

  it.each([
    { name: "local benchmark", env: { [PERF_BENCHMARK_ENV_VAR]: "1" } },
    {
      name: "CI pull_request benchmark",
      env: { CI: "true", GITHUB_EVENT_NAME: "pull_request", [PERF_BENCHMARK_ENV_VAR]: "1" },
    },
    {
      name: "CI push benchmark",
      env: { CI: "true", GITHUB_EVENT_NAME: "push", [PERF_BENCHMARK_ENV_VAR]: "1" },
    },
    {
      name: "CI workflow_dispatch benchmark",
      env: { CI: "true", GITHUB_EVENT_NAME: "workflow_dispatch", [PERF_BENCHMARK_ENV_VAR]: "1" },
    },
  ])("throws on exceeded threshold when PRESSMAKE_RUN_PERF_BENCHMARKS=1 ($name)", ({ env }) => {
    const warn = vi.fn();
    expect(isStrictPerfBenchmarkMode(env)).toBe(true);
    expect(() =>
      assertTimingTarget({
        label: "Offline environment compile (street-block)",
        actualMs: 1516,
        thresholdMs: 1500,
        env,
        warn,
      }),
    ).toThrow(/Offline environment compile \(street-block\) took 1516\.000 ms \(target < 1500 ms\)/);
    expect(warn).not.toHaveBeenCalled();
  });

  it("defaults to process.env and console.warn when env and warn are omitted", () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_EVENT_NAME", "push");
    vi.stubEnv(PERF_BENCHMARK_ENV_VAR, undefined);
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const diagnostic = assertTimingTarget({
      label: "Offline composition routing p90",
      actualMs: 27.812,
      thresholdMs: 25,
    });
    expect(diagnostic).toEqual({
      ok: false,
      warned: true,
      strict: false,
      actualMs: 27.812,
      thresholdMs: 25,
    });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining("Offline composition routing p90 took 27.812 ms (target < 25 ms)"),
    );

    vi.stubEnv(PERF_BENCHMARK_ENV_VAR, "1");
    expect(() =>
      assertTimingTarget({
        label: "Offline composition routing p90",
        actualMs: 27.812,
        thresholdMs: 25,
      }),
    ).toThrow(/Offline composition routing p90 took 27\.812 ms \(target < 25 ms\)/);
  });

  it("preserves functional failure guarantees alongside diagnostic timing warnings", () => {
    const warn = vi.fn();
    const runGuardedCheck = (
      observation: { ok: boolean; durationMs: number },
      env: Readonly<Record<string, string | undefined>>,
    ) => {
      expect(observation.ok).toBe(true);
      return assertTimingTarget({
        label: "Guarded action",
        actualMs: observation.durationMs,
        thresholdMs: 25,
        env,
        warn,
      });
    };

    // 1. Slow but functionally correct -> passes with warning in regular CI/push/PR
    const slowValid = runGuardedCheck(
      { ok: true, durationMs: 80 },
      { CI: "true", GITHUB_EVENT_NAME: "push" },
    );
    expect(slowValid.ok).toBe(false);
    expect(slowValid.warned).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);

    // 2. Fast but functionally wrong -> always fails
    expect(() =>
      runGuardedCheck({ ok: false, durationMs: 2 }, { CI: "true", GITHUB_EVENT_NAME: "pull_request" }),
    ).toThrow();

    // 3. Slow under explicit perf benchmark mode -> always fails
    expect(() =>
      runGuardedCheck(
        { ok: true, durationMs: 80 },
        { CI: "true", GITHUB_EVENT_NAME: "pull_request", [PERF_BENCHMARK_ENV_VAR]: "1" },
      ),
    ).toThrow(/Guarded action took 80\.000 ms \(target < 25 ms\)/);
  });
});
