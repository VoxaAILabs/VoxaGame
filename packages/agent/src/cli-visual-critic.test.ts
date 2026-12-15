import { describe, expect, it } from "vitest";
import {
  DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS,
  runCliVisualCritic,
} from "./cli-visual-critic.js";

describe("cli-visual-critic (Y1)", () => {
  it("sets default blind visual critic timeout to 300_000 ms (5 minutes)", () => {
    expect(DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS).toBe(300_000);
  });

  it("rejects empty frame lists and pre-aborted signals without launching a CLI session", async () => {
    const active = new AbortController();
    await expect(
      runCliVisualCritic(
        { providerId: "codex-cli", modelId: "default" },
        { systemPrompt: "sys", userPrompt: "user", frames: [] },
        active.signal,
      ),
    ).rejects.toMatchObject({ diagnostic: { phase: "input" } });

    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    await expect(
      runCliVisualCritic(
        { providerId: "codex-cli", modelId: "default" },
        {
          systemPrompt: "sys",
          userPrompt: "user",
          frames: [{ mimeType: "image/png", base64: "iVBORw0KGgo=" }],
        },
        aborted.signal,
      ),
    ).rejects.toMatchObject({ diagnostic: { phase: "cancelled" } });
  });
});
