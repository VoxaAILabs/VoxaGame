import {
  createMcpStudioSession as createCoreMcpStudioSession,
  type CreateMcpStudioSessionOptions,
  type McpStudioSession,
} from "./mcp-core.js";

export { createCoreMcpStudioSession };
export {
  PLAYTEST_RUNNER_UNAVAILABLE_CODE,
  PRESSMAKE_MCP_INSTRUCTIONS,
  PRESSMAKE_MCP_TOOLS,
  SIMULATE_RUNNER_UNAVAILABLE_CODE,
  createUnavailablePlaytestRunner,
  dispatchMcpStudioTool,
  resolveContainedMcpExportPath,
  servePressMakeMcpStdio,
  type CreateMcpStudioSessionOptions,
  type DispatchMcpStudioToolOptions,
  type McpSimulateRunner,
  type McpStudioSession,
  type McpToolCallResult,
  type McpToolSpec,
} from "./mcp-core.js";

export async function createMcpStudioSession(
  workspaceDir: string,
  opts?: CreateMcpStudioSessionOptions,
): Promise<McpStudioSession> {
  if (opts?.host || (opts?.playtestRunner && opts.simulateRunner)) {
    return createCoreMcpStudioSession(workspaceDir, opts);
  }
  const { PlaywrightPlaytestRunner, runMultiSeedSimulation } = await import("@pressmake/playtest");
  return createCoreMcpStudioSession(workspaceDir, {
    ...opts,
    playtestRunner: opts?.playtestRunner ?? new PlaywrightPlaytestRunner(),
    simulateRunner: opts?.simulateRunner ?? runMultiSeedSimulation,
  });
}
