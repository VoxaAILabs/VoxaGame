import { MAX_VISUAL_REVIEW_FRAMES, VISUAL_REVIEW_TIMEOUT_MS, reviewFailure, type ReviewPhase } from "@pressmake/protocol";
import { createTempWorkspace } from "@pressmake/core";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type { CodingSession, UserPromptImageAttachment } from "@pressmake/protocol";
import { AcpCodingSession } from "./acp/acp-session.js";
import { CodexCodingSession } from "./codex/codex-session.js";

export interface AnonymousReviewInput {
  systemPrompt: string;
  userPrompt: string;
  frames: readonly { mimeType: UserPromptImageAttachment["mediaType"]; base64: string }[];
}

export const DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS = VISUAL_REVIEW_TIMEOUT_MS;

/** No author session, project files, tool callbacks, global instructions or history. */
export async function runCliVisualCritic(options: {
  providerId: "antigravity-cli" | "codex-cli"; modelId: string; binaryPath?: string; timeoutMs?: number; effort?: string;
}, input: AnonymousReviewInput, signal: AbortSignal): Promise<string> {
  const started = Date.now();
  let phase: ReviewPhase = "input";
  try {
    signal.throwIfAborted();
    if (!input.frames.length || input.frames.length > MAX_VISUAL_REVIEW_FRAMES) throw new Error("Invalid review frame count");
    const timeoutMs = Math.max(15_000, Math.floor(options.timeoutMs ?? DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS));
    phase = "scratch";
    const dir = await createTempWorkspace("blind-review-");
    try {
      phase = "launch";
      const config = { blindReview: true,
        ...(options.modelId !== "default" ? { modelId: options.modelId } : {}),
        ...(options.binaryPath ? { binaryPath: options.binaryPath } : {}) };
      const session: CodingSession = options.providerId === "codex-cli"
        ? new CodexCodingSession({ ...config, ...(options.effort ? { reasoningEffort: options.effort } : {}), imageGenerationEnabled: false, allowedMcpServers: [], webSearchMode: "disabled" })
        : new AcpCodingSession({ ...config, ...(options.effort ? { effort: options.effort } : {}), agentId: "antigravity", sandbox: true });
      const result = await session.run({
        attemptId: randomUUID(), mode: "text", workspaceDir: dir, signal,
        systemPrompt: input.systemPrompt, userPrompt: input.userPrompt,
        userAttachments: input.frames.map(({ mimeType, base64 }, i) => ({
          id: "frame-" + (i + 1), mediaType: mimeType, dataUrl: "data:" + mimeType + ";base64," + base64,
        })),
        command: { kind: "create", projectId: "anonymous", commandId: randomUUID(), expectedRevision: 0,
          expectedCasVersion: 0, workerEpoch: 1, prompt: input.userPrompt, createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + timeoutMs).toISOString() },
      });
      signal.throwIfAborted();
      if (options.providerId === "codex-cli" && result.errorMessage &&
          /^(REVIEW_INSTRUCTIONS|REVIEW_ISOLATION):/.test(result.errorMessage)) {
        throw new Error(result.errorMessage.split(":")[0]);
      }
      phase = "response";
      if (result.cancelled || result.disposition !== "settled" || !result.settled || result.errorMessage ||
          !result.finalText.trim()) throw new Error(result.errorMessage || "Visual critic unavailable");
      return result.finalText;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } catch (error) {
    throw reviewFailure(error, signal.aborted ? "cancelled" : phase, started);
  }
}
