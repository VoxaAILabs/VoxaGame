import { afterEach, expect, it, vi } from "vitest";
import { checkTimingTarget } from "./test-timing.mjs";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("reports slow PR observations without rejecting successful actions", () => {
  vi.stubEnv("CI", "true").stubEnv("GITHUB_EVENT_NAME", "pull_request").stubEnv("PRESSMAKE_RUN_PERF_BENCHMARKS", undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  checkTimingTarget("Fast path", 24, 25);
  expect(warn).not.toHaveBeenCalled();
  checkTimingTarget("Start", 4046.887, 3000);
  checkTimingTarget("Routing", 27.812, 25);
  checkTimingTarget("Offline environment compile", 1516, 1500);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("Offline environment compile took 1516.000 ms (target < 1500 ms)"));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("Start took 4046.887 ms (target < 3000 ms)"));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("Routing took 27.812 ms (target < 25 ms)"));
  for (const ms of [NaN, Infinity, -1]) expect(() => checkTimingTarget("Invalid", ms, 25)).toThrow(/invalid/);
  vi.stubEnv("PRESSMAKE_RUN_PERF_BENCHMARKS", "1");
  expect(() => checkTimingTarget("Offline environment compile", 1516, 1500)).toThrow(/compile took/);
  expect(() => checkTimingTarget("Routing", 27.812, 25)).toThrow(/Routing took/);
});

it.each([["true", "workflow_dispatch"], ["true", "push"], ["false", "pull_request"]])(
  "keeps strict limits under CI=%s and event=%s", (ci, event) => {
    vi.stubEnv("CI", ci).stubEnv("GITHUB_EVENT_NAME", event);
    expect(() => checkTimingTarget("Routing", 25, 25)).toThrow(/Routing took/);
    expect(() => checkTimingTarget("Start", 4046.887, 3000)).toThrow(/Start took/);
  },
);
