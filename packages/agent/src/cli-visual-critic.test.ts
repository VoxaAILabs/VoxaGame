import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CodingSession } from "@pressmake/protocol";
import { runCliVisualCritic } from "./cli-visual-critic.js";

describe("runCliVisualCritic — broken TMPDIR resilience", () => {
  it("creates a real temporary blind-review workspace and succeeds with zero ENOENT when TMPDIR points to a deleted directory", async () => {
    const prevTmpDir = process.env.TMPDIR;
    const prevTemp = process.env.TEMP;
    const prevTmp = process.env.TMP;
    const brokenDir = path.join(
      process.platform === "win32" ? "C:\\NonexistentVoxaCriticTmp" : "/tmp",
      `nonexistent-voxa-critic-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    process.env.TMPDIR = brokenDir;
    process.env.TEMP = brokenDir;
    process.env.TMP = brokenDir;

    let observedWorkspaceDir = "";
    let existedDuringRun = false;

    const fakeSnapshot = {
      formatVersion: 1 as const,
      provider: "codex-cli",
      modelId: "test-critic",
      adapterKind: "codex-cli" as const,
      restoreCapability: "none" as const,
      activeLeafId: null,
      cliSessionId: null,
      payloadJson: "{}",
      savedAt: new Date().toISOString(),
    };

    const fakeSession: CodingSession = {
      adapterKind: "codex-cli",
      async run(req) {
        observedWorkspaceDir = req.workspaceDir;
        existedDuringRun = statSync(req.workspaceDir).isDirectory();
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: '{"decision":"pass","defects":[]}',
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0,
          provider: "codex-cli",
          modelId: "test-critic",
          snapshot: fakeSnapshot,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return fakeSnapshot;
      },
      async restore() {},
    };

    try {
      const text = await runCliVisualCritic(
        {
          providerId: "codex-cli",
          modelId: "default",
          createSession: () => fakeSession,
        },
        {
          systemPrompt: "Review the rendered frame.",
          userPrompt: "Score quality.",
          frames: [{ mimeType: "image/png", base64: "iVBORw0KGgo=" }],
        },
        new AbortController().signal,
      );

      expect(text).toBe('{"decision":"pass","defects":[]}');
      expect(existedDuringRun).toBe(true);
      expect(observedWorkspaceDir).toBeTruthy();
      expect(observedWorkspaceDir.startsWith(brokenDir)).toBe(false);
      // Temporary workspace must be cleaned up after run settles
      expect(existsSync(observedWorkspaceDir)).toBe(false);
    } finally {
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
      if (prevTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = prevTemp;
      if (prevTmp === undefined) delete process.env.TMP;
      else process.env.TMP = prevTmp;
    }
  });
});
