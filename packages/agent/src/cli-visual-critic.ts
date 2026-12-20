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

export interface CliVisualCriticUsage {
  readonly providerId: "antigravity-cli" | "codex-cli";
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly costUsd: number;
}

/** Inactivity watchdog window (not a hard wall-clock turn limit). */
export const DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS = VISUAL_REVIEW_TIMEOUT_MS;

function isTimeoutError(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && (value as { name?: unknown }).name === "TimeoutError");
}

function classifyCliError(message: string): Error {
  const err = new Error(message || "Visual critic unavailable");
  if (/\bEPIPE\b|broken pipe/i.test(message)) return Object.assign(err, { code: "EPIPE" });
  if (/\bECONNRESET\b|exited (?:with|unexpectedly)|stdout closed unexpectedly|stdin (?:error|pipe closed)|pipe closed|socket hang up|connection (?:reset|closed|lost)|stream.?disconnect|unexpected eof/i.test(message)) {
    return Object.assign(err, { code: "ECONNRESET" });
  }
  if (/\bECONNREFUSED\b/i.test(message)) return Object.assign(err, { code: "ECONNREFUSED" });
  if (/\bENETUNREACH\b/i.test(message)) return Object.assign(err, { code: "ENETUNREACH" });
  if (/\bETIMEDOUT\b|timed? ?out|unresponsive|超时/i.test(message)) return Object.assign(err, { code: "ETIMEDOUT" });
  if (/quota (?:exceeded|exhausted)|usage limit|resource_exhausted/i.test(message)) {
    return Object.assign(err, { code: "QUOTA_EXCEEDED" });
  }
  if (/\bHTTP_429\b|\b429\b|too many requests|rate.?limit/i.test(message)) return Object.assign(err, { code: "HTTP_429" });
  if (/\bHTTP_503\b|\b503\b|service.?unavailable/i.test(message)) return Object.assign(err, { code: "HTTP_503" });
  return err;
}

/** No author session, project files, tool callbacks, global instructions or history. */
export async function runCliVisualCritic(options: {
  providerId: "antigravity-cli" | "codex-cli";
  modelId: string;
  binaryPath?: string;
  timeoutMs?: number;
  effort?: string;
  onActivity?: () => void;
  onDispatched?: () => void;
  onUsage?: (usage: CliVisualCriticUsage) => void;
}, input: AnonymousReviewInput, signal: AbortSignal): Promise<string> {
  const started = Date.now();
  let phase: ReviewPhase = "input";
  let closed = false;
  let dispatched = false;
  let timedOut = false;
  const watchdog = new AbortController();
  let idleTimer: NodeJS.Timeout | undefined;
  const clearWatchdog = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  try {
    signal.throwIfAborted();
    if (!input.frames.length || input.frames.length > MAX_VISUAL_REVIEW_FRAMES) throw new Error("Invalid review frame count");
    const idleTimeoutMs = Math.max(15_000, Math.floor(options.timeoutMs ?? DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS));
    const armWatchdog = () => {
      clearWatchdog();
      if (signal.aborted || timedOut) return;
      idleTimer = setTimeout(() => {
        timedOut = true;
        watchdog.abort(new DOMException(`Visual review stalled after ${idleTimeoutMs}ms without activity`, "TimeoutError"));
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };
    const onReviewDispatched = () => {
      if (closed || timedOut || signal.aborted || dispatched) return;
      dispatched = true;
      phase = "provider";
      armWatchdog();
      options.onDispatched?.();
      options.onActivity?.();
    };
    const onReviewActivity = () => {
      if (closed || timedOut || signal.aborted || !dispatched) return;
      armWatchdog();
      options.onActivity?.();
    };
    phase = "scratch";
    const dir = await createTempWorkspace("blind-review-");
    try {
      phase = "launch";
      const config = {
        blindReview: true,
        onReviewDispatched,
        onReviewActivity,
        ...(options.modelId !== "default" ? { modelId: options.modelId } : {}),
        ...(options.binaryPath ? { binaryPath: options.binaryPath } : {}),
      };
      const session: CodingSession = options.providerId === "codex-cli"
        ? new CodexCodingSession({ ...config, ...(options.effort ? { reasoningEffort: options.effort } : {}), imageGenerationEnabled: false, allowedMcpServers: [], webSearchMode: "disabled" })
        : new AcpCodingSession({ ...config, ...(options.effort ? { effort: options.effort } : {}), agentId: "antigravity", sandbox: true });
      const sessionSignal = AbortSignal.any([signal, watchdog.signal]);
      armWatchdog();
      const result = await session.run({
        attemptId: randomUUID(), mode: "text", workspaceDir: dir, signal: sessionSignal,
        systemPrompt: input.systemPrompt, userPrompt: input.userPrompt,
        userAttachments: input.frames.map(({ mimeType, base64 }, i) => ({
          id: "frame-" + (i + 1), mediaType: mimeType, dataUrl: "data:" + mimeType + ";base64," + base64,
        })),
        command: { kind: "create", projectId: "anonymous", commandId: randomUUID(), expectedRevision: 0,
          expectedCasVersion: 0, workerEpoch: 1, prompt: input.userPrompt, createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + idleTimeoutMs).toISOString() },
      });
      clearWatchdog();
      const reportedModel = result.modelId && result.modelId !== "unknown" ? result.modelId : options.modelId;
      if (result.inputTokens > 0 || result.outputTokens > 0 || result.costUsd > 0 || (result.settled && reportedModel)) {
        options.onUsage?.({
          providerId: options.providerId,
          modelId: reportedModel,
          inputTokens: Math.max(0, Math.floor(result.inputTokens ?? 0)),
          outputTokens: Math.max(0, Math.floor(result.outputTokens ?? 0)),
          ...(typeof result.cachedInputTokens === "number" && result.cachedInputTokens > 0
            ? { cachedInputTokens: Math.floor(result.cachedInputTokens) } : {}),
          costUsd: typeof result.costUsd === "number" && Number.isFinite(result.costUsd) && result.costUsd >= 0
            ? result.costUsd : 0,
        });
      }
      if (timedOut) {
        throw reviewFailure(watchdog.signal.reason, "provider", started);
      }
      if (signal.aborted) {
        const reason = signal.reason;
        if (isTimeoutError(reason)) {
          throw reviewFailure(reason, dispatched || phase === "launch" ? "provider" : phase, started);
        }
        throw reviewFailure(reason ?? new Error("Visual review cancelled"), "cancelled", started);
      }
      if (options.providerId === "codex-cli" && result.errorMessage &&
          /^(REVIEW_INSTRUCTIONS|REVIEW_ISOLATION):/.test(result.errorMessage)) {
        phase = "launch";
        throw new Error(result.errorMessage.split(":")[0]);
      }
      if (result.cancelled || result.disposition !== "settled" || !result.settled || result.errorMessage) {
        phase = dispatched ? "provider" : phase;
        throw classifyCliError(result.errorMessage || "Visual critic unavailable");
      }
      phase = "response";
      if (!result.finalText.trim()) throw new Error("Visual critic returned empty response");
      return result.finalText;
    } finally {
      closed = true;
      clearWatchdog();
      await rm(dir, { recursive: true, force: true });
    }
  } catch (error) {
    clearWatchdog();
    if (timedOut) {
      throw reviewFailure(watchdog.signal.reason, "provider", started);
    }
    if (signal.aborted) {
      const reason = signal.reason;
      if (isTimeoutError(reason)) {
        throw reviewFailure(reason, dispatched || phase === "launch" ? "provider" : phase, started);
      }
      throw reviewFailure(reason ?? error, "cancelled", started);
    }
    throw reviewFailure(error, phase, started);
  }
}
