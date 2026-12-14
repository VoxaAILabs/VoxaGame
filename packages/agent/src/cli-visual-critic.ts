import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { resolveVerifiedTempDir } from "@pressmake/core";
import type { CodingSession, UserPromptImageAttachment } from "@pressmake/protocol";
import { AcpCodingSession } from "./acp/acp-session.js";
import { CodexCodingSession } from "./codex/codex-session.js";

export interface AnonymousReviewInput {
  systemPrompt: string;
  userPrompt: string;
  frames: readonly { mimeType: UserPromptImageAttachment["mediaType"]; base64: string }[];
}

export const DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS = 150_000;

/** No author session, project files, tool callbacks, global instructions or history. */
export async function runCliVisualCritic(options: {
  providerId: "antigravity-cli" | "codex-cli"; modelId: string; binaryPath?: string; timeoutMs?: number;
  createSession?: (providerId: "antigravity-cli" | "codex-cli", config: { blindReview: true; modelId?: string; binaryPath?: string }) => CodingSession;
}, input: AnonymousReviewInput, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!input.frames.length || input.frames.length > 24) throw new Error("Invalid review frame count");
  const timeoutMs = Math.max(15_000, Math.floor(options.timeoutMs ?? DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS));
  const tempRoot = await realpath(resolveVerifiedTempDir()).catch(() => resolveVerifiedTempDir());
  const dir = await mkdtemp(path.join(tempRoot, "blind-review-"));
  try {
    const config = { blindReview: true as const,
      ...(options.modelId !== "default" ? { modelId: options.modelId } : {}),
      ...(options.binaryPath ? { binaryPath: options.binaryPath } : {}) };
    const session: CodingSession = options.createSession
      ? options.createSession(options.providerId, config)
      : options.providerId === "codex-cli"
        ? new CodexCodingSession({ ...config, imageGenerationEnabled: false, allowedMcpServers: [], webSearchMode: "disabled" })
        : new AcpCodingSession({ ...config, agentId: "antigravity", sandbox: true });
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
    if (result.cancelled || result.disposition !== "settled" || !result.settled || result.errorMessage ||
        !result.finalText.trim()) throw new Error("Visual critic unavailable");
    return result.finalText;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
