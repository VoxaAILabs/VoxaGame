import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { LOCAL_3D_RESPONSE_LIMIT_BYTES, AiSettingsSchema, DEFAULT_ACP_SETTINGS, type AiSettings } from "@pressmake/protocol";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { CodexCodingSession } from "@pressmake/agent";
import { DesktopAiRuntime, type MainAgentTurnRequest } from "../ai-runtime.js";
import { DesktopMediaExecutor } from "./media-execution.js";
import { resolveLocalChat, runLocalChat } from "./provider-sessions.js";

vi.mock("electron", () => ({ app: { getPath: () => os.tmpdir() } }));
afterEach(() => vi.restoreAllMocks());

const agentId = DEFAULT_ACP_SETTINGS.activeAgentId;
const cli = { found: true, compatible: true, signedIn: true, realPath: "/fixture/cli",
  models: [{ id: "chosen", reasoningEfforts: ["xhigh"], supportsImages: true }] };
const settings = (activeEngine: AiSettings["activeEngine"]) => AiSettingsSchema.parse({
  activeEngine, customInstructions: "DO NOT FORWARD",
  codex: { enabled: true, modelId: "chosen", reasoningEffort: "xhigh", serviceTier: "fast" },
  claudeCode: { enabled: true, modelId: "chosen", effort: "max" },
  acp: { activeAgentId: agentId, agents: { [agentId]: { enabled: true, modelId: "chosen", effort: "xhigh" } } },
  byok: { presetId: "custom-openai", providerId: "custom-openai", modelId: "chosen", baseUrl: "http://127.0.0.1:12000/v1",
    apiProtocol: "openai-completions", thinkingLevel: "high" },
});
function dependencies() {
  return {
    getAiSecret: async () => null,
    byokModelsCache: new Map(),
    probeCodex: async () => cli,
    probeClaudeCode: async () => cli,
    probeAcpAgent: async () => ({ ...cli, agentId, supportsImages: true }),
  } as unknown as Parameters<typeof resolveLocalChat>[1];
}

it.each([
  ["codex-cli", true, { reasoningEffort: "xhigh", serviceTier: "fast", shellNetworkMode: "disabled", allowedMcpServers: [] }],
  ["claude-code", false, { effort: "max" }],
  ["acp-cli", true, { effort: "xhigh", sandbox: true }],
  ["pi-byok", false, { thinkingLevel: "high", retrySettings: { enabled: false } }],
] as const)("pins %s to the active model, no callbacks, no history", async (engine, images, expected) => {
  const route = await resolveLocalChat(settings(engine), dependencies());
  expect(route.info).toEqual({ activeModelLabel: "chosen", supportsInlineImages: images,
    modelDataLocality: engine === "pi-byok" ? "local" : "remote" });
  const session = route.create("/empty", "/private") as unknown as { options: Record<string,unknown> };
  expect(session.options).toMatchObject({ ...expected, modelId: "chosen", isolatedText: true });
  for (const key of ["hostToolCallbacks", "initialSnapshot", "serverPool", "skills", "idleTimeoutMs", "maxTurnTimeoutMs"]) expect(session.options[key]).toBeUndefined();
});

it("requires endpoint-specific image metadata and refuses disabled, unsigned and keyless remote routes", async () => {
  const deps = dependencies();
  const cache = deps.byokModelsCache;
  const s = settings("pi-byok");
  const entry = { expiresAt: Date.now() + 60_000, result: { models: [{ id: "chosen", supportsImages: true }] } };
  cache.set("other", entry as never);
  expect((await resolveLocalChat(s, deps)).info.supportsInlineImages).toBe(false);
  cache.set(["custom-openai","custom-openai",s.byok.baseUrl,s.byok.apiProtocol,"nokey"].join(":"), entry as never);
  expect((await resolveLocalChat(s, deps)).info.supportsInlineImages).toBe(true);
  s.byok.baseUrl = "https://example.invalid/v1";
  await expect(resolveLocalChat(s, deps)).rejects.toThrow(/API Key/);
  const c = settings("codex-cli");
  c.codex.enabled = false;
  await expect(resolveLocalChat(c, deps)).rejects.toThrow(/NO_CHAT/);
  await expect(resolveLocalChat(settings("codex-cli"), { ...deps, probeCodex: async () =>
    ({ ...cli, signedIn: false } as never) })).rejects.toThrow(/NO_CHAT/);
  const acp = await resolveLocalChat(settings("acp-cli"), { ...deps, probeAcpAgent: async () =>
    ({ ...cli, agentId, supportsImages: false } as never) });
  expect(acp.info.supportsInlineImages).toBe(false);
});

it("bypasses project media binding and creator instructions, refuses pin drift, releases a terminal pin", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-route-"));
  const runtime = new DesktopAiRuntime(new InMemorySecretStore(), { settingsFilePath: path.join(dir,"settings.json"), blenderExecutor: null });
  const saved = settings("codex-cli");
  vi.spyOn(runtime, "getSettings").mockResolvedValue(saved);
  vi.spyOn(runtime, "probeCodex").mockResolvedValue(cli as never);
  const bind = vi.spyOn(DesktopMediaExecutor.prototype, "bindPolicy");
  const run = vi.spyOn(CodexCodingSession.prototype, "run").mockImplementation(async function(this: CodexCodingSession, r, emit, callbacks) {
    expect(r.systemPrompt).toBe("model-only");
    expect(callbacks).toBeUndefined();
    emit?.({ type: "assistant_delta", text: "private", attemptId: r.attemptId, timestamp: new Date().toISOString() });
    return { attemptId: r.attemptId, disposition: "settled", settled: true, cancelled: false, finalText: "{}",
      snapshot: await this.exportSnapshot(), provider: "codex-cli", modelId: "chosen", inputTokens: 2, outputTokens: 1, costUsd: 0 };
  });
  const params: MainAgentTurnRequest = { purpose: "local-3d", project: { projectId: "p", name: "test",
    skeletonId: "blank", engineId: "three-3d", servingProfile: "standard-static", createdAt: new Date().toISOString() },
    turnToken: "job", workspaceDir: dir, request: {
      mode: "text", workspaceDir: dir, privateTmpDir: dir, attemptId: "first", userPrompt: "new", systemPrompt: "model-only",
      command: { commandId: "cmd", projectId: "p", kind: "edit", prompt: "model", expectedRevision: 0, expectedCasVersion: 0,
        workerEpoch: 1, createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z" },
    } };
  const event = vi.fn();
  const invoke = () => runtime.runAgentTurn(params, event, new AbortController().signal);
  try {
    await runtime.probeLocal3dModel("job");
    expect((await invoke()).finalText).toBe("{}");
    expect(bind).not.toHaveBeenCalled();
    expect(event).not.toHaveBeenCalled();
    saved.codex.serviceTier = "changed";
    await expect(invoke()).rejects.toMatchObject({ errorCode: "LOCAL_3D_MODEL_FAILED",
      failureDetail: { modelSubreason: "route_pin_changed", modelProvider: "codex-cli", reasoningEffort: "xhigh" } });
    saved.codex.serviceTier = "fast";
    runtime.releaseTurnPin("job");
    await expect(invoke()).rejects.toMatchObject({ errorCode: "LOCAL_3D_MODEL_FAILED",
      failureDetail: { modelSubreason: "route_pin_changed", modelProvider: "codex-cli", reasoningEffort: "xhigh" } });
    expect(run).toHaveBeenCalledTimes(1);
  } finally { await runtime.disposeAll(); await rm(dir, { recursive: true, force: true }); }
});

const modelId = "gpt-6.3-astra";
const secret = "stored-key+12345";
function isolated(options: {
  text?: string; chunks?: string[]; errorMessage?: string; thrown?: Error;
  exit?: { exitCode: number | null; signal: NodeJS.Signals | null }; invalid?: boolean;
}) {
  const session = new CodexCodingSession({ isolatedText: true, modelId });
  const params: MainAgentTurnRequest = {
    purpose: "local-3d", turnToken: "job", workspaceDir: "/empty",
    project: { projectId: "p", name: "test", skeletonId: "blank", engineId: "three-3d",
      servingProfile: "standard-static", createdAt: new Date().toISOString() },
    request: { mode: "text", workspaceDir: "/empty", privateTmpDir: options.invalid ? "" : "/private",
      attemptId: "local", userPrompt: "private brief", systemPrompt: "text",
      command: { commandId: "cmd", projectId: "p", kind: "edit", prompt: "model", expectedRevision: 0,
        expectedCasVersion: 0, workerEpoch: 1, createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z" } },
  };
  if (options.exit) vi.spyOn(session, "getLastRunTelemetry").mockReturnValue({
    ...session.getLastRunTelemetry(), processExits: [{ ...options.exit, role: "codex-app-server",
      stderrTail: "private stderr", cwd: "/Users/private" } as never],
  });
  vi.spyOn(session, "run").mockImplementation(async (req, emit) => {
    for (const text of options.chunks ?? []) {
      emit?.({ type: "assistant_delta", text, attemptId: req.attemptId, timestamp: new Date().toISOString() });
      req.signal!.throwIfAborted();
    }
    if (options.thrown) throw options.thrown;
    return { attemptId: req.attemptId, disposition: options.errorMessage ? "failed" : "settled",
      settled: !options.errorMessage, cancelled: false, finalText: options.text ?? "", snapshot: await session.exportSnapshot(),
      provider: "codex-cli", modelId, inputTokens: 1, outputTokens: 1, costUsd: 0,
      ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}) };
  });
  return runLocalChat({ info: { activeModelLabel: modelId, supportsInlineImages: true, modelDataLocality: "remote" },
    modelProvider: "codex-cli", reasoningEffort: "xhigh", fingerprint: "pin", create: () => session },
    params, new AbortController().signal, [secret, "123456789012345"]);
}

it("keeps Python, key-shaped examples and encoded data byte-for-byte, through the inclusive 1 MiB boundary", async () => {
  expect(LOCAL_3D_RESPONSE_LIMIT_BYTES).toBe(1024 * 1024);
  const source = [
    "max(v, key=lambda x: x.co.z)", "min(v, key=distance)", "key = (mat, rough)", "token = 'wheel'",
    "password_hint = secret_door = 9", "api_key = '123456789012345'", "# [REDACTED_SECRET]",
    "# Authorization: Bearer exampleexampleexample", "# sk-thisisjustanexample1234567890",
    "# " + encodeURIComponent(secret) + " " + Buffer.from(secret).toString("base64"),
  ].join("\n");
  const json = JSON.stringify({ script: source + "\n# " + "车".repeat(50000) + "🚙" });
  const text = " ".repeat(LOCAL_3D_RESPONSE_LIMIT_BYTES - Buffer.byteLength(json)) + json;
  const split = text.indexOf("🚙") + 1;
  await expect(isolated({ text, chunks: [text.slice(0, split), text.slice(split)] })).resolves.toMatchObject({ finalText: text });
  await expect(isolated({ text: source + "\n# " + secret })).rejects.toMatchObject({
    failureDetail: { modelSubreason: "secret_redaction_blocked" } });
});

it("distinguishes a stream abort at the byte limit from a final-only overflow", async () => {
  const text = "车".repeat(Math.floor(LOCAL_3D_RESPONSE_LIMIT_BYTES / 3) + 1);
  for (const options of [{ chunks: [text] }, { text }]) {
    await expect(isolated(options)).rejects.toMatchObject({ message: "RESPONSE_LIMIT",
      failureDetail: { reasonCode: "RESPONSE_LIMIT", modelSubreason: "response_limit", outputBytes: Buffer.byteLength(text) } });
  }
});

it.each([
  [{ errorMessage: "stream disconnected before completion /Users/private" }, "stream_disconnected", {}],
  [{ errorMessage: "idle timeout waiting for SSE" }, "stream_disconnected", {}],
  [{ errorMessage: "CLI failed", exit: { exitCode: 134, signal: null } }, "process_exited", { exitCode: 134 }],
  [{ errorMessage: "CLI failed", exit: { exitCode: null, signal: "SIGKILL" } }, "process_exited", { signalName: "SIGKILL" }],
  [{ errorMessage: "unexpected status 429 Too Many Requests" }, "auth_or_rate_limit", { httpStatus: 429 }],
  [{ thrown: Object.assign(new Error("private stderr"), { status: 401 }) }, "auth_or_rate_limit", { httpStatus: 401 }],
  [{ errorMessage: "forbidden_tool_item" }, "forbidden_tool_item", {}],
  [{ text: "  " }, "empty_response", { outputBytes: 2 }],
  [{ invalid: true }, "invalid_isolated_request", {}],
  [{ thrown: Object.assign(new Error("private stderr"), { name: "TimeoutError" }) }, "model_timeout", { timedOut: true }],
  [{ thrown: new Error("HTTP 503 /Users/private private stderr") }, "provider_error", { httpStatus: 503 }],
] as const)("classifies isolated failure %j as %s without raw context", async (options, modelSubreason, extra) => {
  const failure = await isolated(options).catch(error => error);
  expect(failure).toMatchObject({ failureDetail: { stage: "model_generation", modelSubreason,
    modelId, modelProvider: "codex-cli", reasoningEffort: "xhigh", ...extra } });
  expect(JSON.stringify(failure)).not.toMatch(/private|stderr|\/Users|brief/);
});
