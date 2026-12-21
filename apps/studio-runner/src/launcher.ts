import { z } from "zod";
import { PlayDigestSchema, PlayIdSchema } from "@pressmake/protocol/play";
export { BuildDiagnosticsError, RepairExhausted, type BuildDiagnosticsEnvelope } from "./build/types.js";

// Only the privileged supervisor resolves these identifiers into pinned tools
// and sealed input. No caller-provided environment, argv, paths or mount flags.
export const LaunchRequestSchema = z.object({
  jobId: PlayIdSchema, toolchainDigest: PlayDigestSchema, manifestDigest: PlayDigestSchema,
}).strict();
export type LaunchRequest = z.infer<typeof LaunchRequestSchema>;
export type IsolatedTask = "build" | "check";

const isolation = {
  network: "none", inheritEnv: false, secrets: false, hostSockets: false,
  readOnly: ["/input", "/toolchain"], writable: ["/out", "/tmp"],
  freshNamespace: true, nonRoot: true, resourceLimitsRequired: true,
} as const;
export function launchPlan(task: IsolatedTask, request: unknown) {
  if (task !== "build" && task !== "check") throw new Error("Unknown task");
  return {
    ...isolation, task, request: LaunchRequestSchema.parse(request),
    command: task === "build" ? "/app/dist/build/index.js" : "/app/dist/check/index.js",
    browserSandboxRequired: task === "check",
  } as const;
}

export interface IsolatedLauncher {
  // Only a validated, request-bound BuildDiagnosticsError authorizes a repair.
  // A rejected build never returns a digest, even after a clean protocol exit.
  launch(task: IsolatedTask, request: LaunchRequest, signal: AbortSignal): Promise<{ outputDigest: string }>;
}

// No same-user process fallback. A platform supervisor must enforce the entire
// plan (including network, filesystem and process limits) before accepting work.
export const unavailableLauncher: IsolatedLauncher = {
  async launch(task, request) {
    launchPlan(task, request);
    throw new Error("ISOLATION_UNAVAILABLE");
  },
};
