import { expect, it } from "vitest";
import { launchPlan, runAuthor, unavailableLauncher } from "../src/index.js";
import { runBuild } from "../src/build/index.js";
import { runCheck } from "../src/check/index.js";

const request = { jobId: "job", toolchainDigest: "a".repeat(64), manifestDigest: "b".repeat(64) };
it("has no caller-selected commands, paths, mounts, environment or network", () => {
  for (const patch of [
    { command: "node" }, { jobId: "../job" }, { mounts: [] }, { network: "host" }, { env: {} },
    { input: "/etc" }, { image: "latest" }, { toolchainDigest: "tag" }, { secrets: true },
  ]) expect(() => launchPlan("build", { ...request, ...patch })).toThrow();
  expect(() => launchPlan("shell" as "check", request)).toThrow();
  expect(launchPlan("check", request)).toMatchObject({
    task: "check", network: "none", browserSandboxRequired: true, inheritEnv: false, secrets: false,
    hostSockets: false, nonRoot: true, writable: ["/out", "/tmp"], command: "/app/dist/check/index.js",
  });
});
it("cannot execute work without a trusted supervisor", async () => {
  await expect(unavailableLauncher.launch("build", request, new AbortController().signal)).rejects.toThrow("ISOLATION_UNAVAILABLE");
  await expect(runAuthor(unavailableLauncher)).rejects.toThrow("unavailable");
  await expect(runBuild(request)).rejects.toThrow("unavailable");
  await expect(runCheck(request)).rejects.toThrow("unavailable");
});
it("exposes reviewed orchestration, evidence and adoption helpers through package exports", async () => {
  const agent = await import("@pressmake/agent/studio");
  const host = await import("@pressmake/studio-host/studio");
  const animation = await import("@pressmake/three-runtime/animation-graph");
  expect(agent.resolveProviderStageCapabilities).toBeTypeOf("function");
  expect(agent.buildUnifiedHostTools).toBeTypeOf("function");
  expect(host.matchedActionFrames).toBeTypeOf("function");
  expect(host.shouldAdoptRefinedCandidate).toBeTypeOf("function");
  expect(animation.createActorAnimationGraph).toBeTypeOf("function");
});
