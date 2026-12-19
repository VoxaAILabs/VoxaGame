import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AcpCodingSession,
  ClaudeCodeCodingSession,
  CodexCodingSession,
  PiCodingSession,
  buildCodexDynamicToolSpecs,
  encodePngRgba,
  wrapPcm16LeToWav,
  type AcpCodingSessionOptions,
  type ClaudeCodeCodingSessionOptions,
  type CodexCodingSessionOptions,
  type PiCodingSessionOptions,
} from "@pressmake/agent";
import { creationMediaPolicy, ExternalCliSnapshotSchema, type RuntimeEvent } from "@pressmake/protocol";
import { InMemorySecretStore } from "@pressmake/studio-host/main";

const probeCodexStatusMock = vi.hoisted(() => vi.fn());
const probeClaudeCodeStatusMock = vi.hoisted(() => vi.fn());
const probeAcpAgentStatusMock = vi.hoisted(() => vi.fn());
const generateImageWithCodexMock = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir() },
}));

vi.mock("@pressmake/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pressmake/agent")>();
  return {
    ...actual,
    probeCodexStatus: probeCodexStatusMock,
    probeClaudeCodeStatus: probeClaudeCodeStatusMock,
    probeAcpAgentStatus: probeAcpAgentStatusMock,
    generateImageWithCodex: generateImageWithCodexMock,
  };
});

import {
  DesktopAiRuntime,
  detectManagedCloudGateway,
  resolveDesktopToolSurface,
  type MainAgentTurnRequest,
} from "./ai-runtime.js";
import { DesktopGodotService } from "./godot-service.js";

function makeTinyPng(): Buffer {
  return encodePngRgba({
    width: 4,
    height: 4,
    rgba: new Uint8Array(4 * 4 * 4).fill(200),
  });
}

describe("DesktopAiRuntime — multi-provider BYOK profiles, Gemini image/TTS routing & Claude Code dispatch", () => {
  let tempDir: string;
  let settingsFilePath: string;
  let secretStore: InMemorySecretStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-ai-runtime-test-"));
    settingsFilePath = path.join(tempDir, "ai-settings.json");
    secretStore = new InMemorySecretStore();
    probeCodexStatusMock.mockReset();
    probeClaudeCodeStatusMock.mockReset();
    probeAcpAgentStatusMock.mockReset();
    generateImageWithCodexMock.mockReset();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function blindRequest(kind: "review" | "compare") {
    return {
      type: "run_visual_review" as const, requestId: "private-request", kind,
      scope: { projectId: "internal-project", projectSessionId: "session-secret",
        jobId: "job-private", revision: 1, artifactDigestHex: "c".repeat(64) },
      systemPrompt: "Score frames as JSON", userPrompt: "An original racing game",
      frames: [1, 2, 3, 4, 5, 6].map(i => ({
        base64: makeTinyPng().toString("base64"), mimeType: "image/png" as const,
        slotLabel: "Frame " + i, role: "clean_gameplay" as const,
      })),
    };
  }

  it.each(["codex-cli", "acp-cli"] as const)("routes %s blind images through a fresh tool-free session", async activeEngine => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    const codex = activeEngine === "codex-cli";
    await runtime.saveSettings({ activeEngine, codex: { enabled: true, modelId: "gpt-6.2-sol", reasoningEffort: "xhigh" },
      acp: { activeAgentId: "antigravity", agents: { antigravity: { enabled: true, modelId: "gemini-4-neon", effort: "high" } } },
      customInstructions: "NEVER FORWARD AUTHOR HISTORY" });
    const signed = { signedIn: true, compatible: true, supportsImages: true, accountEmail: "test@invalid" };
    vi.spyOn(runtime, "probeAcpAgent").mockResolvedValue(signed as Awaited<ReturnType<typeof runtime.probeAcpAgent>>);
    vi.spyOn(runtime, "probeCodex").mockResolvedValue(signed as Awaited<ReturnType<typeof runtime.probeCodex>>);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const run = vi.spyOn(codex ? CodexCodingSession.prototype : AcpCodingSession.prototype, "run")
      .mockResolvedValue({ disposition: "settled", settled: true, cancelled: false, finalText: '{"winner":"right"}' } as
        Awaited<ReturnType<AcpCodingSession["run"]>>);
    try {
      for (const kind of ["review", "compare"] as const) {
        const response = await runtime.runVisualReview(blindRequest(kind), new AbortController().signal);
        expect(response.text).toContain("winner");
      }
      expect(timeoutSpy).not.toHaveBeenCalled();
      expect(run.mock.instances[0]).toMatchObject({ options: codex ? { reasoningEffort: "xhigh" } : { effort: "high" } });
      expect(run.mock.instances[0]).not.toBe(run.mock.instances[1]);
      const input = run.mock.calls[0]![0];
      const commandBudgetMs = Date.parse(input.command.expiresAt) - Date.parse(input.command.createdAt);
      expect(commandBudgetMs).toBeGreaterThanOrEqual(295_000);
      expect(commandBudgetMs).toBeLessThanOrEqual(305_000);
      expect(input.userAttachments).toHaveLength(6);
      expect(input.mode).toBe("text");
      expect(input.skills).toBeUndefined();
      expect(JSON.stringify(input)).not.toMatch(/NEVER FORWARD|internal-project|session-secret|job-private|private-request/);
      expect(run.mock.calls[0]).toHaveLength(1);
      signed.supportsImages = false;
      signed.signedIn = false;
      await expect(runtime.runVisualReview(blindRequest("review"), new AbortController().signal)).rejects.toThrow();
      expect(run).toHaveBeenCalledTimes(2);
    } finally { await runtime.disposeAll(); }
  });

  it("allows a progressing blind turn to outlive five minutes, distinguishes stall vs cancel vs disconnect, and returns real usage", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    await runtime.saveSettings({ activeEngine: "codex-cli",
      codex: { enabled: true, modelId: "local", reasoningEffort: "xhigh" } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(runtime, "probeCodex").mockImplementation(async () => {
      vi.advanceTimersByTime(1713);
      return { signedIn: true, compatible: true, supportsImages: true } as Awaited<ReturnType<typeof runtime.probeCodex>>;
    });
    let start!: () => void;
    let launched = new Promise<void>(ok => { start = ok; });
    let finish!: (patch?: Record<string, unknown>) => void;
    let activity!: () => void;
    let dispatch!: () => void;
    const run = vi.spyOn(CodexCodingSession.prototype, "run").mockImplementation(function(this: CodexCodingSession, request) {
      const opts = (this as unknown as { options: { onReviewActivity?: () => void; onReviewDispatched?: () => void } }).options;
      activity = () => opts.onReviewActivity?.();
      dispatch = () => opts.onReviewDispatched?.();
      return new Promise(resolve => {
        let settled = false;
        const done = (patch?: Record<string, unknown>) => {
          if (settled) return;
          settled = true;
          resolve({ disposition: "settled", settled: true, cancelled: false, finalText: "{}", modelId: "local",
            inputTokens: 123, outputTokens: 45, costUsd: 0, provider: "codex-cli", ...patch } as unknown as Awaited<ReturnType<CodexCodingSession["run"]>>);
        };
        finish = done;
        request.signal?.addEventListener("abort", () => done({ disposition: "cancelled", settled: false, cancelled: true, finalText: "" }), { once: true });
        start();
      });
    });
    try {
      // 1. Probe (1713ms) + progressing turn (400s > 300s) succeeds and emits heartbeats + usage.
      let beats = 0;
      const slow = runtime.runVisualReview(blindRequest("review"), new AbortController().signal, () => { beats += 1; });
      await launched;
      dispatch();
      await vi.advanceTimersByTimeAsync(200_000);
      activity();
      await vi.advanceTimersByTimeAsync(98_287);
      expect(run.mock.calls[0]![0].signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(101_713);
      finish();
      expect(await slow).toMatchObject({
        modelId: "local",
        text: "{}",
        usage: { providerId: "codex-cli", modelId: "local", inputTokens: 123, outputTokens: 45, costUsd: 0 },
      });
      expect(beats).toBeGreaterThanOrEqual(3);

      // 2. Silent turn stalls at 300s -> provider/ETIMEDOUT (not cancelled, not retryable).
      launched = new Promise<void>(ok => { start = ok; });
      const stalled = runtime.runVisualReview(blindRequest("review"), new AbortController().signal).catch(e => e.diagnostic);
      await launched;
      dispatch();
      await vi.advanceTimersByTimeAsync(300_001);
      expect(await stalled).toMatchObject({ phase: "provider", errno: "ETIMEDOUT", retryable: false });

      // 3. Real caller cancellation -> phase=cancelled.
      launched = new Promise<void>(ok => { start = ok; });
      const userAc = new AbortController();
      const cancelled = runtime.runVisualReview(blindRequest("review"), userAc.signal).catch(e => e.diagnostic);
      await launched;
      dispatch();
      await vi.advanceTimersByTimeAsync(15_000);
      userAc.abort(new Error("user cancelled"));
      expect(await cancelled).toMatchObject({ phase: "cancelled", errno: "UNKNOWN", retryable: false });

      // 4. Mid-turn CLI disconnect -> provider/ECONNRESET, retryable=false.
      launched = new Promise<void>(ok => { start = ok; });
      const dropped = runtime.runVisualReview(blindRequest("review"), new AbortController().signal).catch(e => e.diagnostic);
      await launched;
      dispatch();
      finish({ disposition: "failed", settled: false, cancelled: false, finalText: "", errorMessage: "Codex app-server exited with signal SIGKILL" });
      expect(await dropped).toMatchObject({ phase: "provider", errno: "ECONNRESET", retryable: false });

      expect(run).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); await runtime.disposeAll(); }
  });

  it("classifies BYOK visual review stalls and socket disconnects honestly and extracts token usage", async () => {
    const key = "opaque-test-credential";
    await secretStore.setSecret("google", key);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let mode: "ok" | "reset" | "stall" | "upstream-abort" = "ok";
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (mode === "upstream-abort") {
        throw Object.assign(new Error("upstream aborted"), { name: "AbortError", cause: { code: "UND_ERR_BODY_TIMEOUT" } });
      }
      if (mode === "reset") {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
      }
      if (mode === "stall") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      }
      return Response.json({
        candidates: [{ content: { parts: [{ text: '{"overallScore":82}' }] } }],
        usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 110, cachedContentTokenCount: 200 },
      });
    });
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, fetchImpl });
    try {
      await runtime.saveSettings({ activeEngine: "pi-byok", byok: { presetId: "google", modelId: "gemini-4-neon", thinkingLevel: "xhigh" } });
      const okRes = await runtime.runVisualReview(blindRequest("review"), new AbortController().signal);
      expect(okRes).toMatchObject({
        modelId: "gemini-4-neon",
        usage: { providerId: "google", modelId: "gemini-4-neon", inputTokens: 900, outputTokens: 110, cachedInputTokens: 200, costUsd: 0 },
      });
      mode = "upstream-abort";
      await expect(runtime.runVisualReview(blindRequest("review"), new AbortController().signal))
        .rejects.toMatchObject({ diagnostic: { phase: "provider", errno: "ETIMEDOUT", retryable: false } });
      mode = "reset";
      await expect(runtime.runVisualReview(blindRequest("review"), new AbortController().signal))
        .rejects.toMatchObject({ diagnostic: { phase: "provider", errno: "ECONNRESET", retryable: false } });
      mode = "stall";
      const stalled = runtime.runVisualReview(blindRequest("review"), new AbortController().signal).catch(e => e.diagnostic);
      await vi.advanceTimersByTimeAsync(300_001);
      expect(await stalled).toMatchObject({ phase: "provider", errno: "ETIMEDOUT", retryable: false });
    } finally { vi.useRealTimers(); await runtime.disposeAll(); }
  });

  it("stops a body with only empty keepalives, releases the reader and preserves real slow JSON progress", async () => {
    await secretStore.setSecret("google", "opaque-stream-credential");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const bodies: ReadableStream<Uint8Array>[] = [];
    const fetchImpl = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, cancel });
      bodies.push(body);
      return new Response(body);
    });
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, fetchImpl });
    const send = (text: string) => controller.enqueue(new TextEncoder().encode(text));
    try {
      await runtime.saveSettings({ activeEngine: "pi-byok", byok: { presetId: "google", modelId: "gemini-4-neon" } });
      const slow = runtime.runVisualReview(blindRequest("review"), new AbortController().signal);
      await vi.advanceTimersByTimeAsync(200_000);
      send('{"candidates":[');
      await vi.advanceTimersByTimeAsync(240_000);
      send('{"content":{"parts":[');
      await vi.advanceTimersByTimeAsync(220_000);
      send('{"text":"{}"}]}}]}');
      controller.close();
      expect(await slow).toMatchObject({ text: "{}" });
      expect(bodies[0]!.locked).toBe(false);
      const stopped = runtime.runVisualReview(blindRequest("review"), new AbortController().signal).catch(e => e.diagnostic);
      await vi.advanceTimersByTimeAsync(210_000);
      send("");
      send("  ");
      await vi.advanceTimersByTimeAsync(90_001);
      expect(cancel).toHaveBeenCalledOnce();
      expect(await stopped).toMatchObject({ phase: "provider", errno: "ETIMEDOUT" });
      expect(bodies[1]!.locked).toBe(false);
    } finally { vi.useRealTimers(); await runtime.disposeAll(); }
  });

  it("rejects one byte over the decoded review budget before choosing a provider", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    const request = blindRequest("review");
    const frame = request.frames[0]!;
    const bytes = 8 * 1024 * 1024;
    const data = Buffer.alloc(bytes).toString("base64");
    request.frames = [data, data, data, Buffer.alloc(bytes + 1).toString("base64")]
      .map((base64, i) => ({ ...frame, slotLabel: "Frame " + (i + 1), base64 }));
    const settings = vi.spyOn(runtime, "getSettings");
    try {
      await expect(runtime.runVisualReview(request, new AbortController().signal)).rejects.toThrow();
      expect(settings).not.toHaveBeenCalled();
    } finally { await runtime.disposeAll(); }
  });

  it("uses a readable active BYOK key only at the main-process endpoint and refuses credential drift", async () => {
    const key = "opaque-test-credential";
    await secretStore.setSecret("google", key);
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ candidates: [{ content: { parts: [{ text: '{"overallScore":80}' }] } }] }));
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, fetchImpl });
    try {
      await runtime.saveSettings({ activeEngine: "pi-byok", byok: { presetId: "google", modelId: "gemini-4-neon", thinkingLevel: "xhigh" } });
      const response = await runtime.runVisualReview(blindRequest("review"), new AbortController().signal);
      expect(response.text).toContain("overallScore");
      const init = fetchImpl.mock.calls[0]![1]!;
      expect(init.headers).toHaveProperty("x-goog-api-key", key);
      expect(JSON.parse(String(init.body)).generationConfig.thinkingConfig.thinkingLevel).toBe("XHIGH");
      expect(String(init.body)).toContain("inlineData");
      expect(String(init.body)).not.toMatch(/internal-project|opaque-test|private-request/);
      await secretStore.setSecret("google", "different-account");
      await expect(runtime.runVisualReview(blindRequest("review"), new AbortController().signal)).rejects.toThrow("critic_unavailable");
      await secretStore.deleteSecret("google");
      await expect(runtime.runVisualReview(blindRequest("review"), new AbortController().signal)).rejects.toThrow("critic_unavailable");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally { await runtime.disposeAll(); }
  });

  it("keeps an in-flight job pinned across mid-job settings saves, isolates next-turn model switches to new jobs, and caps reviewPins at 32", async () => {
    await secretStore.setSecret("google", "opaque-google-review-key");
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ candidates: [{ content: { parts: [{ text: '{"overallScore":88}' }] } }] }));
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, fetchImpl });
    const ts = new Date().toISOString();
    const signedCodex = {
      signedIn: true, compatible: true, supportsImages: true, accountEmail: "creator@invalid",
    };
    const signedAcp = {
      signedIn: true, compatible: true, supportsImages: true,
    };
    vi.spyOn(runtime, "probeCodex").mockResolvedValue(signedCodex as Awaited<ReturnType<typeof runtime.probeCodex>>);
    vi.spyOn(runtime, "probeAcpAgent").mockResolvedValue(signedAcp as Awaited<ReturnType<typeof runtime.probeAcpAgent>>);

    const seenCodexModels: string[] = [];
    const seenAcpModels: string[] = [];
    vi.spyOn(CodexCodingSession.prototype, "run").mockImplementation(async function (this: CodexCodingSession, req) {
      const opts = (this as unknown as { options: CodexCodingSessionOptions }).options;
      seenCodexModels.push(opts.modelId ?? "default");
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: '{"overallScore":90}',
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0,
        provider: "codex-cli",
        modelId: opts.modelId ?? "gpt-6.3-astra",
        snapshot: ExternalCliSnapshotSchema.parse({
          formatVersion: 1,
          adapterKind: "codex-cli",
          provider: "codex-cli",
          modelId: opts.modelId ?? "gpt-6.3-astra",
          restoreCapability: "full",
          cliSessionId: "codex-sess-pin",
          payloadJson: JSON.stringify({ transcript: [] }),
          activeLeafId: "codex-sess-pin",
          savedAt: ts,
        }),
      };
    });
    vi.spyOn(AcpCodingSession.prototype, "run").mockImplementation(async function (this: AcpCodingSession, req) {
      const opts = (this as unknown as { options: AcpCodingSessionOptions }).options;
      seenAcpModels.push(opts.modelId ?? "default");
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: '{"overallScore":92}',
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0,
        provider: "antigravity-cli",
        modelId: opts.modelId ?? "gemini-4-neon",
        snapshot: ExternalCliSnapshotSchema.parse({
          formatVersion: 1,
          adapterKind: "acp-cli",
          provider: "antigravity-cli",
          modelId: opts.modelId ?? "gemini-4-neon",
          restoreCapability: "full",
          cliSessionId: "acp-sess-pin",
          payloadJson: JSON.stringify({ agentId: "antigravity", transcript: [] }),
          activeLeafId: "acp-sess-pin",
          savedAt: ts,
        }),
      };
    });

    const makeStagedTurn = (jobId: string, stage: "bootstrap-playable" | "targeted-refinement", attemptId: string) => ({
      project: {
        projectId: "proj-pin-test",
        name: "Pin Test Game",
        engineId: "three-3d" as const,
        skeletonId: "blank",
        servingProfile: "standard-static" as const,
        createdAt: ts,
      },
      workspaceDir: tempDir,
      request: {
        attemptId,
        workspaceDir: tempDir,
        userPrompt: "Build 3D car soccer",
        systemPrompt: "Studio system",
        mode: "execute" as const,
        stageRouting: {
          stage,
          jobId,
          projectSessionId: "sess-pin-1",
        },
        command: {
          commandId: attemptId,
          kind: "edit" as const,
          projectId: "proj-pin-test",
          expectedCasVersion: 1,
          expectedRevision: 1,
          workerEpoch: 1,
          createdAt: ts,
          expiresAt: "2099-01-01T00:00:00.000Z",
          prompt: "Build 3D car soccer",
        },
      },
    });
    const makeReview = (jobId: string) => ({
      ...blindRequest("review"),
      scope: {
        projectId: "proj-pin-test",
        projectSessionId: "sess-pin-1",
        jobId,
        revision: 1,
        artifactDigestHex: "c".repeat(64),
      },
    });

    try {
      // Scenario A: job-A starts on codex-cli / gpt-6.3-astra; mid-job user edits ElevenLabs & mediaDefaults
      await runtime.saveSettings({
        activeEngine: "codex-cli",
        codex: { enabled: true, modelId: "gpt-6.3-astra" },
        acp: {
          activeAgentId: "antigravity",
          agents: { antigravity: { enabled: true, modelId: "gemini-4-neon" } },
        },
      });
      const stage1 = await runtime.runAgentTurn(
        makeStagedTurn("job-A", "bootstrap-playable", "att-a-1"),
        () => {},
        new AbortController().signal,
      );
      expect(stage1.settled).toBe(true);
      expect(seenCodexModels).toEqual(["gpt-6.3-astra"]);

      await runtime.saveSettings({
        providers: { elevenlabs: { enabled: false } },
        mediaDefaults: {
          music: { providerId: "pressmake-procedural", modelId: "procedural-bgm" },
        },
      });

      // Visual review + follow-up refinement for job-A MUST NOT throw "Review settings changed"
      const reviewA1 = await runtime.runVisualReview(makeReview("job-A"), new AbortController().signal);
      expect(reviewA1.modelId).toBe("gpt-6.3-astra");
      const stage2 = await runtime.runAgentTurn(
        makeStagedTurn("job-A", "targeted-refinement", "att-a-2"),
        () => {},
        new AbortController().signal,
      );
      expect(stage2.settled).toBe(true);
      expect(seenCodexModels).toEqual(["gpt-6.3-astra", "gpt-6.3-astra", "gpt-6.3-astra"]);
      expect(seenAcpModels).toEqual([]);

      // Scenario B: mid-job user switches default engine/model for next turn -> job-A stays pinned on codex-cli / gpt-6.3-astra,
      // while brand-new job-B immediately picks up acp-cli / gemini-4-neon!
      await runtime.saveSettings({
        activeEngine: "acp-cli",
        codex: { enabled: true, modelId: "gpt-6.2-sol" },
        acp: {
          activeAgentId: "antigravity",
          agents: { antigravity: { enabled: true, modelId: "gemini-4-neon" } },
        },
      });

      const reviewA2 = await runtime.runVisualReview(makeReview("job-A"), new AbortController().signal);
      expect(reviewA2.modelId).toBe("gpt-6.3-astra");
      const stage3 = await runtime.runAgentTurn(
        makeStagedTurn("job-A", "targeted-refinement", "att-a-3"),
        () => {},
        new AbortController().signal,
      );
      expect(stage3.settled).toBe(true);
      expect(seenCodexModels).toEqual(["gpt-6.3-astra", "gpt-6.3-astra", "gpt-6.3-astra", "gpt-6.3-astra", "gpt-6.3-astra"]);
      expect(seenAcpModels).toEqual([]);

      const jobBStage1 = await runtime.runAgentTurn(
        makeStagedTurn("job-B", "bootstrap-playable", "att-b-1"),
        () => {},
        new AbortController().signal,
      );
      expect(jobBStage1.settled).toBe(true);
      const jobBReview = await runtime.runVisualReview(makeReview("job-B"), new AbortController().signal);
      expect(jobBReview.modelId).toBe("gemini-4-neon");
      expect(seenAcpModels).toEqual(["gemini-4-neon", "gemini-4-neon"]);

      // Scenario C: reviewPins stays strictly capped at 32 entries and clears on disposeAll
      for (let i = 0; i < 40; i++) {
        await runtime.runVisualReview(makeReview(`job-cap-${i}`), new AbortController().signal);
      }
      const pins = (runtime as unknown as { reviewPins: Map<string, unknown> }).reviewPins;
      expect(pins.size).toBe(32);
      expect(pins.has(JSON.stringify(["proj-pin-test", "sess-pin-1", "job-cap-0"]))).toBe(false);
      expect(pins.has(JSON.stringify(["proj-pin-test", "sess-pin-1", "job-cap-39"]))).toBe(true);

      await runtime.disposeAll();
      expect(pins.size).toBe(0);
    } finally {
      await runtime.disposeAll();
    }
  });

  it.each(["codex-cli", "claude-code", "acp-cli"] as const)("preserves %s when updating or clearing instructions with a partial save", async (activeEngine) => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      await runtime.saveSettings({ activeEngine, customInstructions: "original" });
      await expect(runtime.saveSettings({ customInstructions: "  Use crisp pixel art  " })).resolves.toMatchObject({
        activeEngine, customInstructions: "Use crisp pixel art",
      });
      const cleared = await runtime.saveSettings({ customInstructions: "" });
      expect(cleared.activeEngine).toBe(activeEngine);
      expect(cleared.customInstructions).toBeUndefined();
      await expect(runtime.saveSettings({ activeEngine: "pi-byok" })).resolves.toMatchObject({ activeEngine: "pi-byok" });
    } finally {
      await runtime.disposeAll();
    }
  });

  it("preserves independent BYOK providerProfiles across preset switches, reloads, and other-tab saves without wiping keys", async () => {
    await secretStore.setSecret("openai", "sk-openai-key-111111111111");
    await secretStore.setSecret("google", "AIzaSyGoogleKey2222222222222222");
    await secretStore.setSecret("custom-openai", "sk-custom-key-333333333333");

    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });

    // 1. Save OpenAI profile
    const s1 = await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: {
        presetId: "openai",
        modelId: "gpt-6.2-sol",
        thinkingLevel: "high",
      },
    });
    expect(s1.byok.providerProfiles?.openai).toEqual({
      modelId: "gpt-6.2-sol",
      apiProtocol: "openai-responses",
      thinkingLevel: "high",
    });

    // 2. Switch to Google Gemini (without passing providerProfiles in payload)
    const s2 = await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: {
        presetId: "google",
        modelId: "gemini-4-hydrogen",
        thinkingLevel: "medium",
      },
    });
    expect(s2.byok.presetId).toBe("google");
    expect(s2.byok.providerProfiles?.openai).toEqual({
      modelId: "gpt-6.2-sol",
      apiProtocol: "openai-responses",
      thinkingLevel: "high",
    });
    expect(s2.byok.providerProfiles?.google).toEqual({
      modelId: "gemini-4-hydrogen",
      apiProtocol: "google-generative-ai",
      thinkingLevel: "medium",
    });

    // 3. Switch to custom-openai with custom baseUrl
    const s3 = await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: {
        presetId: "custom-openai",
        modelId: "qwen-max",
        baseUrl: "https://custom.example.com/v1",
        apiProtocol: "openai-completions",
      },
    });
    expect(s3.byok.providerProfiles?.["custom-openai"]).toEqual({
      modelId: "qwen-max",
      baseUrl: "https://custom.example.com/v1",
      apiProtocol: "openai-completions",
    });
    expect(s3.byok.providerProfiles?.openai?.modelId).toBe("gpt-6.2-sol");
    expect(s3.byok.providerProfiles?.google?.modelId).toBe("gemini-4-hydrogen");

    // 4. Updating Claude Code / Media tab does NOT wipe BYOK profiles
    const s4 = await runtime.saveSettings({
      activeEngine: "claude-code",
      claudeCode: { enabled: true, modelId: "opus", effort: "high", permissionMode: "acceptEdits" },
      media: { imageProvider: "gemini", geminiImageModel: "gemini-2.5-flash-image", geminiTtsModel: "gemini-3.1-flash-tts-preview", geminiTtsVoice: "Leda" },
    });
    expect(s4.byok.providerProfiles?.openai?.modelId).toBe("gpt-6.2-sol");
    expect(s4.byok.providerProfiles?.google?.modelId).toBe("gemini-4-hydrogen");
    expect(s4.byok.providerProfiles?.["custom-openai"]?.baseUrl).toBe("https://custom.example.com/v1");

    // 5. Switching back to openai without specifying modelId restores saved openai profile!
    const s5 = await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: { presetId: "openai" },
    });
    expect(s5.byok.modelId).toBe("gpt-6.2-sol");
    expect(s5.byok.thinkingLevel).toBe("high");
    expect(s5.byok.baseUrl).toBeUndefined();

    // 6. Fresh DesktopAiRuntime instance reloads all independent profiles & keys remain intact
    const reloaded = new DesktopAiRuntime(secretStore, { settingsFilePath });
    const loaded = await reloaded.getSettings();
    expect(loaded.byok.providerProfiles?.openai?.modelId).toBe("gpt-6.2-sol");
    expect(loaded.byok.providerProfiles?.google?.modelId).toBe("gemini-4-hydrogen");
    expect(loaded.byok.providerProfiles?.["custom-openai"]?.baseUrl).toBe("https://custom.example.com/v1");
    expect(await secretStore.listConfiguredProviders()).toEqual(["custom-openai", "google", "openai"]);

    await runtime.disposeAll();
    await reloaded.disposeAll();
  });

  it("routes generateImage across auto/gemini/codex, routes generateTts via Gemini, and redacts all keys", async () => {
    const png = makeTinyPng();
    const pcm = Buffer.alloc(24000); // 0.5s at 24kHz
    const googleSecret = "AIzaSyDesktopMediaKey1234567890ABCD";

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        generationConfig?: { responseModalities?: string[] };
      };
      if (body.generationConfig?.responseModalities?.includes("IMAGE")) {
        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/png", data: png.toString("base64") } }] } },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("tts")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(`Unexpected URL ${url}`, { status: 400 });
    });

    generateImageWithCodexMock.mockResolvedValue({ bytes: png, mediaType: "image/png" });
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, fetchImpl: fetchMock });

    // No keys & Codex disabled -> unavailable
    expect(await runtime.getMediaCapabilities()).toMatchObject({
      imageAvailable: false,
      activeImageProvider: "none",
      geminiImageReady: false,
      codexImageReady: false,
      geminiTtsReady: false,
    });
    await expect(runtime.generateImage({ prompt: "sword" }, new AbortController().signal)).rejects.toThrow();
    await expect(runtime.generateTts({ text: "hello" }, new AbortController().signal)).rejects.toThrow();

    // Enable Codex only -> auto falls back to Codex
    await runtime.saveSettings({ activeEngine: "codex-cli", codex: { enabled: true, imageGenerationEnabled: true } });
    expect((await runtime.getMediaCapabilities()).activeImageProvider).toBe("codex");
    const codexImg = await runtime.generateImage({ prompt: "shield" }, new AbortController().signal);
    expect(codexImg.provider).toBe("codex-cli");
    expect(generateImageWithCodexMock).toHaveBeenCalledTimes(1);

    // Save Google key -> auto prefers Gemini for image + enables Gemini TTS!
    await secretStore.setSecret("google", googleSecret);
    expect(await runtime.getMediaCapabilities()).toMatchObject({
      imageAvailable: true,
      activeImageProvider: "gemini",
      geminiImageReady: true,
      codexImageReady: true,
      geminiTtsReady: true,
    });
    const geminiImg = await runtime.generateImage({ prompt: "lantern", aspectRatio: "16:9" }, new AbortController().signal);
    expect(geminiImg.provider).toBe("google");
    expect(geminiImg.model).toBe("nano-banana-2.1");
    expect(geminiImg.mediaType).toBe("image/png");

    // Explicit media.imageProvider="codex" routes to Codex even when Google key is saved
    await runtime.saveSettings({
      media: {
        imageProvider: "codex",
        geminiImageModel: "gemini-2.5-flash-image",
        geminiTtsModel: "gemini-3.1-flash-tts-preview",
        geminiTtsVoice: "Leda",
      },
    });
    expect((await runtime.getMediaCapabilities()).activeImageProvider).toBe("codex");
    const forcedCodex = await runtime.generateImage({ prompt: "potion" }, new AbortController().signal);
    expect(forcedCodex.provider).toBe("codex-cli");

    // Explicit media.imageProvider="gemini" requires Google key
    await runtime.saveSettings({
      media: {
        imageProvider: "gemini",
        geminiImageModel: "gemini-2.5-flash-image",
        geminiTtsModel: "gemini-3.1-flash-tts-preview",
        geminiTtsVoice: "Leda",
      },
    });
    const ttsRes = await runtime.generateTts({ text: "Level complete!" }, new AbortController().signal);
    expect(ttsRes.mediaType).toBe("audio/wav");
    expect(ttsRes.voice).toBe("Leda");
    expect(ttsRes.sampleRate).toBe(24000);
    expect(ttsRes.durationSec).toBeCloseTo(0.5, 6);

    // Verify redaction on upstream failure containing stored secret
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: `Denied key ${googleSecret}` } }), { status: 403 }),
    );
    try {
      await runtime.generateTts({ text: "fail me" }, new AbortController().signal);
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(googleSecret);
      expect(msg).toBe("Gemini TTS failed (HTTP 403)");
    }

    // Delete Google key -> explicit providerId="google" rejects cleanly even while Codex is enabled,
    // and auto gracefully falls back to Codex until Codex is also disabled!
    await secretStore.deleteSecret("google");
    await expect(
      runtime.generateImage({ prompt: "star", providerId: "google" }, new AbortController().signal),
    ).rejects.toThrow(/尚未连接|设置 → 服务商/);
    const fallbackCodex = await runtime.generateImage({ prompt: "star" }, new AbortController().signal);
    expect(fallbackCodex.provider).toBe("codex-cli");
    await runtime.saveSettings({ codex: { enabled: false, imageGenerationEnabled: false } });
    await expect(runtime.generateImage({ prompt: "star" }, new AbortController().signal)).rejects.toThrow(
      /设置 → 服务商/,
    );

    await runtime.disposeAll();
  });

  it("routes multi-provider image/speech (OpenAI, OpenRouter, keyless localhost custom), per-request overrides, and custom LLM providers", async () => {
    const png = makeTinyPng();
    const wav = wrapPcm16LeToWav(Buffer.alloc(24000), 24000, 1);
    const mp3 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0xff, 0xfb, 0x90, 0x00]),
      Buffer.alloc(4096, 0x55),
    ]);
    const openAiSecret = "sk-openai-multi-secret-1234567890";
    const openRouterSecret = "sk-or-v1-multi-secret-9876543210";

    const seenCalls: Array<{ url: string; auth: string | null; body?: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      seenCalls.push({ url, auth, ...(body ? { body } : {}) });

      if (url.endsWith("/images/generations")) {
        return new Response(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }), { status: 200 });
      }
      if (url.endsWith("/chat/completions")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  images: [{ image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.openai.com/v1/audio/speech") {
        return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
      }
      if (url === "http://127.0.0.1:8880/v1/audio/speech") {
        return new Response(new Uint8Array(mp3), { status: 200, headers: { "content-type": "audio/mpeg" } });
      }
      if (url === "http://127.0.0.1:11434/v1/models") {
        return new Response(
          JSON.stringify({ data: [{ id: "qwen2.5-coder:14b" }, { id: "llama3.3:8b" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(`Unexpected ${url}`, { status: 404 });
    });

    await secretStore.setSecret("openai", openAiSecret);
    await secretStore.setSecret("openrouter", openRouterSecret);

    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, fetchImpl: fetchMock });

    // Rejects colliding or duplicate customProvider IDs
    await expect(
      runtime.saveSettings({
        customProviders: [
          {
            id: "openai",
            displayName: "Bad",
            enabled: true,
            baseUrl: "http://127.0.0.1:8000/v1",
            capabilities: ["llm"],
            llmProtocol: "openai-completions",
            llmModels: ["x"],
            imageModels: [],
            speechModels: [],
          },
        ],
      }),
    ).rejects.toThrow(/冲突/);

    // Save custom keyless loopback providers + mediaDefaults + built-in override
    await runtime.saveSettings({
      providers: {
        openai: { baseUrl: "https://api.openai.com/v1", defaultSpeechVoice: "coral" },
      },
      customProviders: [
        {
          id: "local-kokoro",
          displayName: "Local Kokoro & Flux",
          enabled: true,
          baseUrl: "http://127.0.0.1:8880/v1",
          capabilities: ["image", "speech"],
          llmProtocol: "openai-completions",
          imageProtocol: "openai-images",
          speechProtocol: "openai-speech",
          llmModels: [],
          imageModels: ["flux-schnell"],
          speechModels: ["kokoro-v1"],
          defaultSpeechVoice: "af_bella",
        },
        {
          id: "local-ollama",
          displayName: "Local Ollama",
          enabled: true,
          baseUrl: "http://127.0.0.1:11434/v1",
          capabilities: ["llm"],
          llmProtocol: "openai-completions",
          llmModels: ["qwen2.5-coder:14b"],
          imageModels: [],
          speechModels: [],
        },
      ],
      mediaDefaults: {
        image: { providerId: "openai", modelId: "gpt-image-1" },
        speech: { providerId: "openai", modelId: "gpt-4o-mini-tts" },
      },
    });

    const caps = await runtime.getMediaCapabilities();
    expect(caps.imageAvailable).toBe(true);
    expect(caps.speechAvailable).toBe(true);
    expect(caps.resolvedDefaults.image).toMatchObject({ providerId: "openai", modelId: "gpt-image-2.6" });
    expect(caps.resolvedDefaults.speech).toMatchObject({ providerId: "openai", modelId: "gpt-4o-mini-tts" });

    // 1. Default image (retired gpt-image-1 auto-migrates to gpt-image-2.6); per-request override -> OpenRouter & keyless localhost Flux
    const openAiImg = await runtime.generateImage({ prompt: "coin", transparentBackground: true }, new AbortController().signal);
    expect(openAiImg.provider).toBe("openai");
    expect(openAiImg.model).toBe("gpt-image-2.6");

    const orImg = await runtime.generateImage(
      { prompt: "dragon", providerId: "openrouter", modelId: "openai/gpt-5-image-mini" },
      new AbortController().signal,
    );
    expect(orImg.provider).toBe("openrouter");
    expect(orImg.model).toBe("openai/gpt-image-2.6");

    const localImg = await runtime.generateImage(
      { prompt: "forest tile", providerId: "local-kokoro", modelId: "flux-schnell" },
      new AbortController().signal,
    );
    expect(localImg.provider).toBe("local-kokoro");
    expect(localImg.model).toBe("flux-schnell");
    const localImgCall = seenCalls.find((c) => c.url === "http://127.0.0.1:8880/v1/images/generations");
    expect(localImgCall?.auth).toBeNull();
    await runtime.saveSettings({
      providers: { openai: { baseUrl: "http://127.0.0.1:8880/V1", imageModels: ["gpt-image-1"] } },
    });
    const redirected = await runtime.generateImage({ prompt: "coin", providerId: "openai" }, new AbortController().signal);
    expect(redirected.model).toBe("gpt-image-1");
    expect(seenCalls.at(-1)?.url).toBe("http://127.0.0.1:8880/V1/images/generations");
    expect((await runtime.getSettings()).providers?.openai?.baseUrl).toBe("http://127.0.0.1:8880/V1");
    await runtime.saveSettings({
      providers: { openai: { baseUrl: "https://api.openai.com/v1", defaultSpeechVoice: "coral" } },
    });

    // 2. Default speech -> OpenAI coral WAV; per-request override -> keyless localhost Kokoro MP3 with default voice af_bella
    const openAiSpeech = await runtime.generateTts({ text: "Welcome!" }, new AbortController().signal);
    expect(openAiSpeech.provider).toBe("openai");
    expect(openAiSpeech.voice).toBe("coral");
    expect(openAiSpeech.mediaType).toBe("audio/wav");

    const localSpeech = await runtime.generateTts(
      { text: "Ready!", providerId: "local-kokoro", model: "kokoro-v1" },
      new AbortController().signal,
    );
    expect(localSpeech.provider).toBe("local-kokoro");
    expect(localSpeech.voice).toBe("af_bella");
    expect(localSpeech.mediaType).toBe("audio/mpeg");

    // 3. Keyless custom LLM provider discovery via listByokModels
    const discovered = await runtime.listByokModels({ providerId: "local-ollama", forceRefresh: true });
    expect(discovered.source).toBe("live");
    expect(discovered.providerId).toBe("local-ollama");
    expect(discovered.models.map((m) => m.id)).toContain("qwen2.5-coder:14b");

    // 4. Keyless custom LLM provider live testByok + PiCodingSession runAgentTurn!
    const localLlmServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1,"model":"qwen2.5-coder:14b","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    });
    await new Promise<void>((resolve) => localLlmServer.listen(0, "127.0.0.1", resolve));
    const llmPort = (localLlmServer.address() as { port: number }).port;
    try {
      await runtime.saveSettings({
        customProviders: [
          {
            id: "local-ollama",
            displayName: "Local Ollama",
            enabled: true,
            baseUrl: `http://127.0.0.1:${llmPort}/v1`,
            capabilities: ["llm"],
            llmProtocol: "openai-completions",
            llmModels: ["qwen2.5-coder:14b"],
            imageModels: [],
            speechModels: [],
          },
        ],
        activeEngine: "pi-byok",
        byok: {
          presetId: "custom-openai",
          providerId: "local-ollama",
          modelId: "qwen2.5-coder:14b",
        },
      });

      const testRes = await runtime.testByok({ providerId: "local-ollama" });
      expect(testRes.ok, testRes.errorMessage).toBe(true);
      expect(testRes.providerId).toBe("local-ollama");
      expect(testRes.replyPreview).toContain("OK");

      // Verify runAgentTurn passes keyless custom provider cleanly to PiCodingSession
      let seenCustomPiOpts: PiCodingSessionOptions | undefined;
      vi.spyOn(PiCodingSession.prototype, "run").mockImplementationOnce(async function (
        this: PiCodingSession,
        req,
      ) {
        seenCustomPiOpts = (this as unknown as { options: PiCodingSessionOptions }).options;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "local ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "local-ollama",
          modelId: "qwen2.5-coder:14b",
          snapshot: await this.exportSnapshot(),
        };
      });
      const ts = new Date().toISOString();
      const turn = await runtime.runAgentTurn(
        {
          project: {
            projectId: "proj-local-llm",
            name: "Local LLM Game",
            engineId: "phaser-2d",
            skeletonId: "sunlit-cove",
            servingProfile: "standard-static",
            createdAt: ts,
          },
          workspaceDir: tempDir,
          request: {
            attemptId: "att-local-llm",
            workspaceDir: tempDir,
            userPrompt: "Check speed",
            systemPrompt: "Studio system",
            command: {
              commandId: "att-local-llm",
              kind: "edit",
              projectId: "proj-local-llm",
              expectedCasVersion: 1,
              expectedRevision: 1,
              workerEpoch: 1,
              createdAt: ts,
              expiresAt: "2099-01-01T00:00:00.000Z",
              prompt: "Check speed",
            },
          },
        },
        () => {},
        new AbortController().signal,
      );
      expect(turn.settled).toBe(true);
      expect(seenCustomPiOpts?.provider).toBe("local-ollama");
      expect(seenCustomPiOpts?.baseUrl).toBe(`http://127.0.0.1:${llmPort}/v1`);
      expect(seenCustomPiOpts?.presetId).toBeUndefined();
      expect(seenCustomPiOpts?.apiKey).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => localLlmServer.close(() => resolve()));
    }

    await runtime.disposeAll();
  });

  it("caches probeClaudeCode with forceRefresh and dispatches runAgentTurn to ClaudeCodeCodingSession + wires media callbacks", async () => {
    probeClaudeCodeStatusMock
      .mockResolvedValueOnce({
        found: true,
        binaryPath: "/opt/homebrew/bin/claude",
        realPath: "/opt/homebrew/bin/claude",
        source: "common",
        version: "2.1.18",
        compatible: true,
        signedIn: true,
        accountEmail: "dev@pressmake.ai",
        subscriptionType: "max",
        models: [{ id: "sonnet", displayName: "Claude Sonnet" }],
        diagnostic: null,
        checkedAt: "2026-11-29T16:00:00.000Z",
      })
      .mockResolvedValueOnce({
        found: true,
        binaryPath: "/opt/homebrew/bin/claude",
        realPath: "/opt/homebrew/bin/claude",
        source: "common",
        version: "2.1.19",
        compatible: true,
        signedIn: true,
        accountEmail: "dev@pressmake.ai",
        subscriptionType: "max",
        models: [{ id: "sonnet", displayName: "Claude Sonnet" }],
        diagnostic: null,
        checkedAt: "2026-11-29T16:05:00.000Z",
      });

    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    const first = await runtime.probeClaudeCode();
    const second = await runtime.probeClaudeCode();
    expect(first.version).toBe("2.1.18");
    expect(second.version).toBe("2.1.18");
    expect(probeClaudeCodeStatusMock).toHaveBeenCalledTimes(1);

    const refreshed = await runtime.probeClaudeCode({ forceRefresh: true });
    expect(refreshed.version).toBe("2.1.19");
    expect(probeClaudeCodeStatusMock).toHaveBeenCalledTimes(2);

    // Claude Code disabled -> throws clear error
    await runtime.saveSettings({
      activeEngine: "claude-code",
      claudeCode: { enabled: false, permissionMode: "acceptEdits" },
    });
    const ts = new Date().toISOString();
    const makeTurnParams = (attemptId: string) => ({
      project: {
        projectId: "proj-cc",
        name: "CC Game",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static" as const,
        createdAt: ts,
      },
      workspaceDir: tempDir,
      request: {
        attemptId,
        workspaceDir: tempDir,
        userPrompt: "Polish jumps",
        systemPrompt: "Studio system",
        command: {
          commandId: attemptId,
          kind: "edit" as const,
          projectId: "proj-cc",
          expectedCasVersion: 1,
          expectedRevision: 1,
          workerEpoch: 1,
          createdAt: ts,
          expiresAt: "2099-01-01T00:00:00.000Z",
          prompt: "Polish jumps",
        },
      },
    });

    await expect(
      runtime.runAgentTurn(makeTurnParams("att-disabled"), () => {}, new AbortController().signal),
    ).rejects.toThrow(/Claude Code CLI 尚未启用/);

    // Enable Claude Code -> runs WITHOUT needing any BYOK API key, and redacts thinkingSnippet & summary!
    const storedSecret = "AIzaSyStoredSecretToRedact888888";
    await secretStore.setSecret("google", storedSecret);
    await runtime.saveSettings({
      activeEngine: "claude-code",
      claudeCode: {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/claude",
        modelId: "claude-opus-4-6",
        effort: "max",
        permissionMode: "acceptEdits",
      },
    });

    let seenClaudeOpts: ClaudeCodeCodingSessionOptions | undefined;
    const claudeRunSpy = vi
      .spyOn(ClaudeCodeCodingSession.prototype, "run")
      .mockImplementation(async function (this: ClaudeCodeCodingSession, req, emit) {
        seenClaudeOpts = (this as unknown as { options: ClaudeCodeCodingSessionOptions }).options;
        emit?.({
          type: "thinking_pulse",
          attemptId: req.attemptId,
          thinkingChars: 42,
          thinkingSnippet: `checking key ${storedSecret} in env`,
          timestamp: ts,
        });
        emit?.({
          type: "tool_finished",
          attemptId: req.attemptId,
          callId: "c1",
          toolName: "Read",
          ok: true,
          durationMs: 12,
          summary: `read line containing ${storedSecret}`,
          timestamp: ts,
        });
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: `Done without leaking ${storedSecret}`,
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.002,
          provider: "claude-code",
          modelId: "claude-opus-4-6",
          snapshot: ExternalCliSnapshotSchema.parse({
            formatVersion: 1,
            adapterKind: "claude-code",
            provider: "claude-code",
            modelId: "claude-opus-4-6",
            restoreCapability: "full",
            cliSessionId: "cc-1",
            payloadJson: JSON.stringify({ transcript: [] }),
            activeLeafId: "cc-1",
            savedAt: ts,
          }),
        };
      });

    const events: RuntimeEvent[] = [];
    const ccResult = await runtime.runAgentTurn(
      makeTurnParams("att-cc-ok"),
      (ev) => events.push(ev),
      new AbortController().signal,
    );
    expect(claudeRunSpy).toHaveBeenCalledTimes(1);
    expect(seenClaudeOpts).toMatchObject({
      binaryPath: "/opt/homebrew/bin/claude",
      modelId: "claude-opus-4-6",
      effort: "max",
      permissionMode: "acceptEdits",
    });
    expect(ccResult.settled).toBe(true);
    expect(ccResult.finalText).not.toContain(storedSecret);
    expect(JSON.stringify(events)).not.toContain(storedSecret);
    const pulse = events.find((e) => e.type === "thinking_pulse");
    expect(pulse?.type === "thinking_pulse" && pulse.thinkingSnippet).toContain("[REDACTED_SECRET]");
    const toolEnd = events.find((e) => e.type === "tool_finished");
    expect(toolEnd?.type === "tool_finished" && toolEnd.summary).toContain("[REDACTED_SECRET]");

    // Verify Pi BYOK turn receives wired hostToolCallbacks.generateImage & generateTts when Google key is saved!
    await secretStore.setSecret("openai", "sk-openai-pi-1234567890");
    await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: { presetId: "openai", modelId: "gpt-6.2-sol" },
    });
    let seenPiOpts: PiCodingSessionOptions | undefined;
    const piRunSpy = vi
      .spyOn(PiCodingSession.prototype, "run")
      .mockImplementation(async function (this: PiCodingSession, req) {
        seenPiOpts = (this as unknown as { options: PiCodingSessionOptions }).options;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "openai",
          modelId: "gpt-6.2-sol",
          snapshot: await this.exportSnapshot(),
        };
      });

    await runtime.runAgentTurn(makeTurnParams("att-pi-callbacks"), () => {}, new AbortController().signal);
    expect(piRunSpy).toHaveBeenCalledTimes(1);
    expect(typeof seenPiOpts?.hostToolCallbacks?.generateImage).toBe("function");
    expect(typeof seenPiOpts?.hostToolCallbacks?.generateTts).toBe("function");

    const denied = creationMediaPolicy("Build everything from scratch without external assets");
    const grant = creationMediaPolicy("请调用图像生成工具生成海报", { prior: denied });
    runtime.bindCreatorMediaPolicy("proj-cc", denied);
    for (const [id, mediaPolicy, enabled] of [
      ["reopened", grant, true],
      ["revoked", creationMediaPolicy("No images", { prior: grant }), false],
    ] as const) {
      const params = makeTurnParams(id);
      await runtime.runAgentTurn({
        ...params, project: { ...params.project, mediaPolicy: denied }, request: { ...params.request, mediaPolicy },
      }, () => {}, new AbortController().signal);
      const sent = piRunSpy.mock.calls.at(-1)![0];
      expect(Boolean(seenPiOpts?.hostToolCallbacks?.generateImage)).toBe(enabled);
      const asset = buildCodexDynamicToolSpecs({
        mode: "execute", toolSurface: "unified", callbacks: seenPiOpts?.hostToolCallbacks,
        mediaPolicy: sent.mediaPolicy, blockedMediaKinds: sent.blockedMediaKinds,
      }).find(s => s.name === "pressmake_asset")!;
      const actions = (asset.inputSchema.properties as { action: { enum: string[] } }).action.enum;
      expect(actions.includes("generate_image")).toBe(enabled);
      expect(actions).not.toContain("generate_3d_model");
    }

    // Finding #1: runAgentTurn rejects disabled built-in AND disabled custom LLM providers
    await runtime.saveSettings({
      activeEngine: "pi-byok",
      byok: { presetId: "openai", modelId: "gpt-6.2-sol" },
      providers: { openai: { enabled: false } },
    });
    await expect(
      runtime.runAgentTurn(makeTurnParams("att-disabled-builtin"), () => {}, new AbortController().signal),
    ).rejects.toThrow(/服务商已停用/);

    await runtime.saveSettings({
      activeEngine: "pi-byok",
      providers: { openai: { enabled: true } },
      customProviders: [
        {
          id: "local-disabled-llm",
          displayName: "Disabled Local LLM",
          enabled: false,
          baseUrl: "http://127.0.0.1:11434/v1",
          capabilities: ["llm"],
          llmProtocol: "openai-completions",
          llmModels: ["qwen2.5-coder"],
          imageModels: [],
          speechModels: [],
        },
      ],
      byok: { presetId: "custom-openai", providerId: "local-disabled-llm", modelId: "qwen2.5-coder" },
    });
    await expect(
      runtime.runAgentTurn(makeTurnParams("att-disabled-custom"), () => {}, new AbortController().signal),
    ).rejects.toThrow(/服务商已停用/);

    // M6: Global customInstructions persists across partial saves, clears on empty string, and injects into systemPrompt!
    await runtime.saveSettings({
      activeEngine: "pi-byok",
      providers: { openai: { enabled: true } },
      byok: { presetId: "openai", modelId: "gpt-6.2-sol" },
      customInstructions: "  始终使用简体中文与街机清晰反馈  ",
    });
    // Partial save on another section MUST preserve customInstructions
    const afterPartial = await runtime.saveSettings({
      activeEngine: "pi-byok",
      codex: { enabled: false, imageGenerationEnabled: true, webSearchMode: "cached", projectPermissions: {} },
    });
    expect(afterPartial.customInstructions).toBe("始终使用简体中文与街机清晰反馈");

    let capturedPiSystemPrompt = "";
    piRunSpy.mockImplementationOnce(async function (this: PiCodingSession, req) {
      capturedPiSystemPrompt = req.systemPrompt;
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: "ok",
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0,
        provider: "openai",
        modelId: "gpt-6.2-sol",
        snapshot: await this.exportSnapshot(),
      };
    });
    await runtime.runAgentTurn(makeTurnParams("att-m6-instructions"), () => {}, new AbortController().signal);
    expect(capturedPiSystemPrompt).toContain("[Global Creator Custom Instructions]");
    expect(capturedPiSystemPrompt).toContain("始终使用简体中文与街机清晰反馈");

    const cleared = await runtime.saveSettings({ customInstructions: "   " });
    expect(cleared.customInstructions).toBeUndefined();

    await runtime.disposeAll();
  });

  it("defaults Desktop tool surface to unified 7-tool catalog during turns, respects PRESSMAKE_TOOL_SURFACE=legacy, and detects managed cloud gateway", async () => {
    const prevSurface = process.env.PRESSMAKE_TOOL_SURFACE;
    const prevGateway = process.env.PRESSMAKE_MANAGED_GATEWAY_URL;
    delete process.env.PRESSMAKE_TOOL_SURFACE;
    delete process.env.PRESSMAKE_MANAGED_GATEWAY_URL;
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      expect(resolveDesktopToolSurface({})).toBe("unified");
      expect(resolveDesktopToolSurface({ PRESSMAKE_TOOL_SURFACE: "legacy" })).toBe("legacy");
      expect(runtime.getToolSurface({})).toBe("unified");

      expect(detectManagedCloudGateway(undefined, {}).configured).toBe(false);
      expect(
        detectManagedCloudGateway(undefined, {
          PRESSMAKE_MANAGED_GATEWAY_URL: "https://gateway.pressmake.example/v1",
        }),
      ).toMatchObject({
        configured: true,
        source: "env",
        gatewayUrl: "https://gateway.pressmake.example/v1",
      });
      expect(
        detectManagedCloudGateway(undefined, {
          PRESSMAKE_CLOUD_API_URL: "http://evil.example.com/v1",
        }).configured,
      ).toBe(false);

      // Keyless managed gateway custom preset detected cleanly and permitted during runAgentTurn
      process.env.PRESSMAKE_MANAGED_GATEWAY_URL = "https://gateway.pressmake.example/v1";
      await runtime.saveSettings({
        activeEngine: "pi-byok",
        customProviders: [
          {
            id: "pressmake-managed",
            displayName: "PressMake Cloud",
            baseUrl: "https://gateway.pressmake.example/v1",
            enabled: true,
            capabilities: ["llm"],
            llmProtocol: "openai-completions",
            llmModels: ["pm-cloud-1"],
          },
        ],
        byok: {
          presetId: "custom-openai",
          providerId: "pressmake-managed",
          modelId: "pm-cloud-1",
          baseUrl: "https://gateway.pressmake.example/v1",
          apiProtocol: "openai-completions",
        },
      });
      const managedInfo = await runtime.getManagedCloudInfo();
      expect(managedInfo.configured).toBe(true);

      let webToolNames: string[] = [];
      let godotToolNames: string[] = [];
      let envDuringUnifiedTurn: string | undefined = "sentinel";
      let capturedUnifiedPrompt = "";
      let capturedPiToolSurface: string | undefined;
      vi.spyOn(PiCodingSession.prototype, "run").mockImplementationOnce(async function (this: PiCodingSession, req) {
        const opts = (this as unknown as { options: PiCodingSessionOptions }).options;
        envDuringUnifiedTurn = process.env.PRESSMAKE_TOOL_SURFACE;
        capturedUnifiedPrompt = req.systemPrompt;
        capturedPiToolSurface = opts.hostToolCallbacks?.toolSurface;
        webToolNames = buildCodexDynamicToolSpecs({
          mode: "execute",
          engineId: "three-3d",
          callbacks: {
            ...opts.hostToolCallbacks,
            playtestCandidate: async () => ({ ok: true, promotable: true, passedCount: 1, totalCount: 1, failedAssertions: [], consoleErrors: [], summary: "ok", screenshotDataUrls: [] }),
          },
        }).map((s) => s.name);
        godotToolNames = buildCodexDynamicToolSpecs({
          mode: "execute",
          engineId: "godot-4",
          callbacks: {
            ...opts.hostToolCallbacks,
            godot: { probeStatus: async () => ({}), runHeadless: async () => ({}) },
          },
        }).map((s) => s.name);
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "pressmake-managed",
          modelId: "pm-cloud-1",
          snapshot: await this.exportSnapshot(),
        };
      });
      const managedTs = "2026-01-01T00:00:00.000Z";
      const makeManagedTurnRequest = (
        attemptId: string,
        mode: "execute" | "plan",
        prompt: string,
      ): MainAgentTurnRequest => ({
        project: {
          projectId: "proj-managed",
          name: "Managed",
          engineId: "three-3d",
          skeletonId: "blank",
          servingProfile: "standard-static",
          createdAt: managedTs,
        },
        workspaceDir: tempDir,
        request: {
          attemptId,
          workspaceDir: tempDir,
          mode,
          systemPrompt: "sys",
          userPrompt: prompt,
          command: {
            commandId: attemptId,
            kind: "edit",
            projectId: "proj-managed",
            expectedCasVersion: 1,
            expectedRevision: 1,
            workerEpoch: 1,
            createdAt: managedTs,
            expiresAt: "2099-01-01T00:00:00.000Z",
            prompt,
          },
        },
      });
      await runtime.runAgentTurn(
        makeManagedTurnRequest("att-managed-unified", "execute", "make it shine"),
        () => {},
        new AbortController().signal,
      );
      // Zero global process.env mutation during or after turn!
      expect(envDuringUnifiedTurn).toBeUndefined();
      expect(process.env.PRESSMAKE_TOOL_SURFACE).toBeUndefined();
      expect(capturedPiToolSurface).toBe("unified");
      expect(capturedUnifiedPrompt).toContain("[Registered Press Make Unified Tools (Execute Mode)]");
      expect(capturedUnifiedPrompt).toContain("`pressmake_asset`");
      expect(capturedUnifiedPrompt).not.toContain("`pressmake_godot`");
      expect(webToolNames.length).toBeLessThanOrEqual(5);
      expect(webToolNames).not.toContain("pressmake_godot");
      expect(godotToolNames).toContain("pressmake_godot");

      // Codex CLI also receives explicit toolSurface without mutating process.env
      await runtime.saveSettings({ activeEngine: "codex-cli", codex: { enabled: true } });
      let codexOptsSurface: string | undefined;
      let codexTurnSurface: string | undefined;
      let codexEnvDuringTurn: string | undefined = "sentinel";
      vi.spyOn(CodexCodingSession.prototype, "run").mockImplementationOnce(async function (
        this: CodexCodingSession,
        req,
        _emit,
        _callbacks,
        turnOptions,
      ) {
        codexOptsSurface = (this as unknown as { options: CodexCodingSessionOptions }).options.toolSurface;
        codexTurnSurface = turnOptions?.toolSurface;
        codexEnvDuringTurn = process.env.PRESSMAKE_TOOL_SURFACE;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "codex ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "codex-cli",
          modelId: "gpt-6.2-sol",
          snapshot: await this.exportSnapshot(),
        };
      });
      await runtime.runAgentTurn(
        makeManagedTurnRequest("att-codex-unified", "plan", "plan check"),
        () => {},
        new AbortController().signal,
      );
      expect(codexOptsSurface).toBe("unified");
      expect(codexTurnSurface).toBe("unified");
      expect(codexEnvDuringTurn).toBeUndefined();

      // Explicit legacy override is respected without injecting unified tool guidance
      await runtime.saveSettings({ activeEngine: "pi-byok" });
      process.env.PRESSMAKE_TOOL_SURFACE = "legacy";
      let legacyCount = 0;
      let capturedLegacyPrompt = "";
      let capturedLegacySurface: string | undefined;
      vi.spyOn(PiCodingSession.prototype, "run").mockImplementationOnce(async function (this: PiCodingSession, req) {
        const opts = (this as unknown as { options: PiCodingSessionOptions }).options;
        capturedLegacyPrompt = req.systemPrompt;
        capturedLegacySurface = opts.hostToolCallbacks?.toolSurface;
        legacyCount = buildCodexDynamicToolSpecs({
          mode: "execute",
          engineId: "three-3d",
          callbacks: opts.hostToolCallbacks,
        }).length;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "ok",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
          provider: "pressmake-managed",
          modelId: "pm-cloud-1",
          snapshot: await this.exportSnapshot(),
        };
      });
      await runtime.runAgentTurn(
        makeManagedTurnRequest("att-managed-legacy", "execute", "legacy check"),
        () => {},
        new AbortController().signal,
      );
      expect(capturedLegacySurface).toBe("legacy");
      expect(capturedLegacyPrompt).not.toContain("[Registered Press Make Unified Tools");
      expect(legacyCount).toBeGreaterThan(7);
      expect(process.env.PRESSMAKE_TOOL_SURFACE).toBe("legacy");
    } finally {
      if (prevSurface === undefined) delete process.env.PRESSMAKE_TOOL_SURFACE;
      else process.env.PRESSMAKE_TOOL_SURFACE = prevSurface;
      if (prevGateway === undefined) delete process.env.PRESSMAKE_MANAGED_GATEWAY_URL;
      else process.env.PRESSMAKE_MANAGED_GATEWAY_URL = prevGateway;
      await runtime.disposeAll();
    }
  });

  it("caches probeAcpAgent, gates disabled Antigravity, dispatches AcpCodingSession, and redacts secrets", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      const ts = new Date().toISOString();
      probeAcpAgentStatusMock
        .mockResolvedValueOnce({
          agentId: "antigravity",
          displayName: "Antigravity CLI",
          found: true,
          binaryPath: "/opt/homebrew/bin/agy",
          realPath: "/opt/homebrew/bin/agy",
          source: "path",
          version: "1.5.24",
          compatible: true,
          signedIn: true,
          authStatus: "signed-in",
          tierName: "Google AI Ultra",
          supportsHttpMcp: true,
          supportsFork: true,
          supportsImages: true,
          models: [{ id: "gemini-4-neon", displayName: "Gemini 4 Neon", reasoningEfforts: ["low", "high", "xhigh"] }],
          modes: ["accept-edits", "auto", "plan"],
          diagnostic: null,
          checkedAt: ts,
        })
        .mockResolvedValueOnce({
          agentId: "antigravity",
          displayName: "Antigravity CLI",
          found: true,
          binaryPath: "/opt/homebrew/bin/agy",
          realPath: "/opt/homebrew/bin/agy",
          source: "path",
          version: "1.5.25",
          compatible: true,
          signedIn: true,
          authStatus: "signed-in",
          tierName: "Google AI Ultra",
          supportsHttpMcp: true,
          supportsFork: true,
          supportsImages: true,
          models: [],
          modes: [],
          diagnostic: null,
          checkedAt: ts,
        });

      const first = await runtime.probeAcpAgent({ agentId: "antigravity" });
      const second = await runtime.probeAcpAgent({ agentId: "antigravity" });
      expect(first.version).toBe("1.5.24");
      expect(second.version).toBe("1.5.24");
      expect(probeAcpAgentStatusMock).toHaveBeenCalledTimes(1);

      const refreshed = await runtime.probeAcpAgent({ agentId: "antigravity", forceRefresh: true });
      expect(refreshed.version).toBe("1.5.25");
      expect(probeAcpAgentStatusMock).toHaveBeenCalledTimes(2);

      // Disabled Antigravity rejects with localized guidance
      await runtime.saveSettings({
        activeEngine: "acp-cli",
        acp: {
          activeAgentId: "antigravity",
          agents: { antigravity: { enabled: false, permissionMode: "accept-edits", sandbox: true } },
        },
      });
      const makeParams = (attemptId: string) => ({
        project: {
          projectId: "proj-agy",
          name: "AGY Game",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          servingProfile: "standard-static" as const,
          createdAt: ts,
        },
        workspaceDir: tempDir,
        request: {
          attemptId,
          workspaceDir: tempDir,
          userPrompt: "Tighten controls",
          systemPrompt: "Studio system",
          command: {
            commandId: attemptId,
            kind: "edit" as const,
            projectId: "proj-agy",
            expectedCasVersion: 1,
            expectedRevision: 1,
            workerEpoch: 1,
            createdAt: ts,
            expiresAt: "2099-01-01T00:00:00.000Z",
            prompt: "Tighten controls",
          },
        },
      });
      await expect(
        runtime.runAgentTurn(makeParams("att-agy-off"), () => {}, new AbortController().signal),
      ).rejects.toThrow(/Antigravity CLI 尚未启用/);

      // Enable Antigravity -> dispatches AcpCodingSession and redacts stored keys
      const secret = "sk-ant-agy-secret-9999999999";
      await secretStore.setSecret("anthropic", secret);
      await runtime.saveSettings({
        activeEngine: "acp-cli",
        acp: {
          activeAgentId: "antigravity",
          agents: {
            antigravity: {
              enabled: true,
              binaryPath: "/opt/homebrew/bin/agy",
              modelId: "gemini-4-neon",
              effort: "xhigh",
              permissionMode: "accept-edits",
              sandbox: true,
            },
          },
        },
      });

      let seenOpts: AcpCodingSessionOptions | undefined;
      vi.spyOn(AcpCodingSession.prototype, "run").mockImplementationOnce(async function (
        this: AcpCodingSession,
        req,
      ) {
        seenOpts = (this as unknown as { options: AcpCodingSessionOptions }).options;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: `Updated cleanly without leaking ${secret}`,
          inputTokens: 50,
          outputTokens: 20,
          costUsd: 0,
          provider: "antigravity-cli",
          modelId: "gemini-4-neon",
          snapshot: ExternalCliSnapshotSchema.parse({
            formatVersion: 1,
            adapterKind: "acp-cli",
            provider: "antigravity-cli",
            modelId: "gemini-4-neon",
            restoreCapability: "full",
            cliSessionId: "agy-sess-9",
            payloadJson: JSON.stringify({ agentId: "antigravity", transcript: [] }),
            activeLeafId: "agy-sess-9",
            savedAt: ts,
          }),
        };
      });

      const out = await runtime.runAgentTurn(makeParams("att-agy-ok"), () => {}, new AbortController().signal);
      expect(seenOpts).toMatchObject({
        agentId: "antigravity",
        binaryPath: "/opt/homebrew/bin/agy",
        modelId: "gemini-4-neon",
        effort: "xhigh",
        permissionMode: "accept-edits",
        sandbox: true,
      });
      expect(out.settled).toBe(true);
      expect(out.finalText).not.toContain(secret);
      expect(out.finalText).toContain("[REDACTED_SECRET]");
    } finally {
      await runtime.disposeAll();
    }
  });

  it("coalesces concurrent CLI probes, isolates probeCodex override path from cache, and guards non-LLM media providers in testByok", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      let releaseCodex!: () => void;
      const codexGate = new Promise<void>((r) => { releaseCodex = r; });
      const defaultCodexStatus = {
        found: true,
        binaryPath: "/usr/local/bin/codex",
        source: "path",
        version: "0.99.0",
        compatible: true,
        signedIn: true,
        authStatus: "signed-in",
        diagnostic: null,
      };
      const overrideCodexStatus = {
        ...defaultCodexStatus,
        binaryPath: "/tmp/alt-codex",
        found: false,
      };
      probeCodexStatusMock.mockImplementation(async (opts?: { binaryPath?: string }) => {
        if (opts?.binaryPath === "/tmp/alt-codex") return overrideCodexStatus;
        await codexGate;
        return defaultCodexStatus;
      });

      const pA = runtime.probeCodex();
      const pB = runtime.probeCodex();
      releaseCodex();
      const [resA, resB] = await Promise.all([pA, pB]);
      expect(resA).toEqual(defaultCodexStatus);
      expect(resB).toEqual(defaultCodexStatus);
      expect(probeCodexStatusMock).toHaveBeenCalledTimes(1);

      // Probing an override binaryPath MUST NOT overwrite the cached default Codex status
      const alt = await runtime.probeCodex({ binaryPath: "/tmp/alt-codex" });
      expect(alt.binaryPath).toBe("/tmp/alt-codex");
      const cachedAgain = await runtime.probeCodex();
      expect(cachedAgain).toEqual(defaultCodexStatus);
      expect(probeCodexStatusMock).toHaveBeenCalledTimes(2);

      // Non-LLM built-in media providers without a probe return a clear media-only diagnostic instead of falling through to OpenAI chat test
      const tripoTest = await runtime.testByok({ providerId: "tripo" });
      expect(tripoTest.ok).toBe(false);
      expect(tripoTest.providerId).toBe("tripo");
      expect(tripoTest.errorMessage).toContain("媒体素材生成");

      // ElevenLabs supports lightweight connection probing (fails cleanly when no key is saved)
      const elevenMissingKey = await runtime.testByok({ providerId: "elevenlabs" });
      expect(elevenMissingKey.ok).toBe(false);
      expect(elevenMissingKey.providerId).toBe("elevenlabs");
      expect(elevenMissingKey.errorMessage).toContain("API Key");
    } finally {
      await runtime.disposeAll();
    }
  });

  it("tests ElevenLabs connection via lightweight GET /v1/models and redacts secrets on failure", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const runtime = new DesktopAiRuntime(secretStore, {
      settingsFilePath,
      fetchImpl: fetchMock,
    });
    try {
      await secretStore.setSecret("elevenlabs", "xi_test_canary_987654");
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify([{ model_id: "eleven_flash_v2_5" }, { model_id: "eleven_v4" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      const okRes = await runtime.testByok({ providerId: "elevenlabs" });
      expect(okRes.ok).toBe(true);
      expect(okRes.providerId).toBe("elevenlabs");
      expect(okRes.replyPreview).toBe("ElevenLabs (2 models)");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [reqUrl, reqInit] = fetchMock.mock.calls[0]!;
      expect(String(reqUrl)).toBe("https://api.elevenlabs.io/v1/models");
      expect((reqInit?.headers as Record<string, string>)["xi-api-key"]).toBe("xi_test_canary_987654");

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: { status: "invalid_api_key", message: "Invalid key xi_test_canary_987654" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      );
      const failRes = await runtime.testByok({ providerId: "elevenlabs" });
      expect(failRes.ok).toBe(false);
      expect(failRes.providerId).toBe("elevenlabs");
      expect(failRes.errorMessage).not.toContain("xi_test_canary_987654");
    } finally {
      await runtime.disposeAll();
    }
  });

  it("coalesces fresh CLI probes after changing paths and discards late cache updates for old paths", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const probeMocks = [probeCodexStatusMock, probeClaudeCodeStatusMock, probeAcpAgentStatusMock];
    const probePath = async ({ binaryPath }: { binaryPath: string }) => {
      if (path.basename(binaryPath).startsWith("old-")) await oldGate;
      return { binaryPath, found: true };
    };
    probeCodexStatusMock.mockImplementation(probePath);
    probeClaudeCodeStatusMock.mockImplementation(probePath);
    probeAcpAgentStatusMock.mockImplementation((_profile, options) => probePath(options));
    const paths = (prefix: string) => ["codex", "claude", "agy"].map((name) => path.join(tempDir, prefix + "-" + name));
    const savePaths = ([codex, claude, agy]: string[]) => runtime.saveSettings({
      codex: { binaryPath: codex },
      claudeCode: { binaryPath: claude },
      acp: { agents: { antigravity: { binaryPath: agy } } },
    });
    const probes = (forceRefresh = false) => Promise.all([
      runtime.probeCodex({ forceRefresh }),
      runtime.probeClaudeCode({ forceRefresh }),
      runtime.probeAcpAgent({ forceRefresh }),
    ]).then((statuses) => statuses.map((status) => status.binaryPath));

    try {
      const previousPaths = paths("old");
      const latestPaths = paths("new");
      await savePaths(previousPaths);
      const old = probes();
      await vi.waitFor(() => {
        for (const mock of probeMocks) expect(mock).toHaveBeenCalledTimes(1);
      });
      await savePaths(latestPaths);
      const current = probes();
      const force = probes(true);
      await expect(force).resolves.toEqual(latestPaths);
      releaseOld();
      await expect(current).resolves.toEqual(latestPaths);
      await expect(old).resolves.toEqual(previousPaths);
      await expect(probes()).resolves.toEqual(latestPaths);
      for (const mock of probeMocks) expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      releaseOld();
      await runtime.disposeAll();
    }
  });

  it("keeps a custom speech-only provider out of managed AI readiness", async () => {
    const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath });
    try {
      const settings = await runtime.saveSettings({
        customProviders: [{
          id: "pressmake-cloud-audio",
          displayName: "Cloud Speech",
          baseUrl: "https://audio.example.invalid/v1",
          capabilities: ["speech"],
          speechProtocol: "openai-speech",
          speechModels: ["speech-v1"],
        }],
      });
      expect(detectManagedCloudGateway(settings, {})).toMatchObject({
        configured: false,
        customPresets: [{ id: "pressmake-cloud-audio", capabilities: ["speech"] }],
      });
    } finally {
      await runtime.disposeAll();
    }
  });

  it("cancels a coalesced Godot template install while its environment probe is pending", async () => {
    const service = new DesktopGodotService(path.join(tempDir, "godot.json"));
    const installed = {
      found: true,
      available: true,
      version: "4.7.2.stable.official",
      configuredPath: "",
      problem: null,
      webTemplatesInstalled: true,
      selfContained: false,
    };
    let resolveProbe!: (status: typeof installed) => void;
    const probeGate = new Promise<typeof installed>((resolve) => { resolveProbe = resolve; });
    const probe = vi.spyOn(service, "probeStatus").mockReturnValueOnce(probeGate).mockResolvedValue(installed);
    try {
      const first = service.startWebTemplatesInstall();
      const second = service.startWebTemplatesInstall();
      expect(probe).toHaveBeenCalledTimes(1);
      const cancelled = service.cancelInstall();
      resolveProbe(installed);
      const statuses = await Promise.all([first, second, cancelled]);
      expect(statuses.map((status) => status.state)).toEqual(["cancelled", "cancelled", "cancelled"]);
      await expect(service.startWebTemplatesInstall()).resolves.toMatchObject({ state: "done" });
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      resolveProbe(installed);
      await service.dispose();
    }
  });
});
