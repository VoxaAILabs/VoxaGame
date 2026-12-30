import { afterEach, expect, it } from "vitest";
import { getProjectVisualCriticAdapter, setProjectVisualCriticAdapter } from "../verification/visual-critic.js";
import {
  clearProjectVisualCriticsForTest,
  getProjectVisualCriticConfig,
  hasRegisteredVisualCritic,
  registerVisualCriticForProject,
  unregisterVisualCriticForProject,
  type AgentTurnVisualCriticConfig,
} from "./project-visual-critic.js";
import * as agentTurn from "./turn-helpers/agent-turn.js";

function config(modelId: string): AgentTurnVisualCriticConfig {
  return { visualCriticAdapter: { modelId, async evaluateBlindFrames() { return {}; } } };
}

function expectRegistration(projectId: string, expected?: AgentTurnVisualCriticConfig): void {
  expect(getProjectVisualCriticConfig(projectId)).toBe(expected);
  expect(hasRegisteredVisualCritic(projectId)).toBe(expected !== undefined);
  expect(getProjectVisualCriticAdapter(projectId)).toBe(expected?.visualCriticAdapter);
}

afterEach(clearProjectVisualCriticsForTest);

it("keeps project configurations and verification adapters isolated on unregister", () => {
  const first = config("first");
  const second = config("second");
  registerVisualCriticForProject("a", first);
  expectRegistration("b");
  registerVisualCriticForProject("b", second);
  expectRegistration("a", first);
  expectRegistration("b", second);

  unregisterVisualCriticForProject("a");
  expectRegistration("a");
  expectRegistration("b", second);
});

it("shares replacements and teardown with the original agent-turn exports", () => {
  const original: agentTurn.AgentTurnVisualCriticConfig = {
    ...config("original"),
    maxRefinementRounds: 2,
    outputLocale: "en-US",
    onTargetedRefinementRound: async () => null,
  };
  agentTurn.registerVisualCriticForProject("a", original);
  expectRegistration("a", original);

  const replacement = config("replacement");
  registerVisualCriticForProject("a", replacement);
  expectRegistration("a", replacement);
  expect(agentTurn.hasRegisteredVisualCritic("a")).toBe(true);

  agentTurn.unregisterVisualCriticForProject("a");
  expectRegistration("a");
});

it("clears all project configs and standalone verification adapters on timeline reset", () => {
  registerVisualCriticForProject("a", config("first"));
  registerVisualCriticForProject("b", config("second"));
  setProjectVisualCriticAdapter("verification-only", config("standalone").visualCriticAdapter);
  expect(hasRegisteredVisualCritic("verification-only")).toBe(false);

  agentTurn.clearFirstPlayableTimelineHistoryForTest();
  expectRegistration("a");
  expectRegistration("b");
  expectRegistration("verification-only");
});
