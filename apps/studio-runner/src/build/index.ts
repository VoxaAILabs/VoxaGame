import { pathToFileURL } from "node:url";
import { unavailableLauncher, type LaunchRequest } from "../launcher.js";
import {
  runSupervisedIsolatedBuild,
  validateBuildLaunchPlan,
  type SupervisedBuildRunFailure,
  type SupervisedBuildRunOptions,
  type SupervisedBuildRunResult,
} from "./isolation.js";

export * from "./types.js";
export * from "./isolation.js";
export * from "./scheduler.js";
export * from "./executor.js";

export type RunBuildOptions = SupervisedBuildRunOptions;
export type RunBuildResult = SupervisedBuildRunResult | SupervisedBuildRunFailure;

/**
 * Fixed privilege-separated build entrypoint.
 *
 * Always validates the request via frozen `launchPlan("build", request)` and
 * fails closed whenever no trusted platform supervisor (`IsolatedLauncher`) is
 * supplied. Never falls back to an unisolated same-user process.
 */
export async function runBuild(
  request: LaunchRequest,
  options?: RunBuildOptions,
): Promise<RunBuildResult> {
  validateBuildLaunchPlan(request);
  if (!options?.launcher || options.launcher === unavailableLauncher) {
    throw new Error("ISOLATION_UNAVAILABLE: Isolated build unavailable without a trusted supervisor");
  }
  return runSupervisedIsolatedBuild(request, options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { isolatedBuild } = await import("./isolated.js");
  await isolatedBuild();
}
