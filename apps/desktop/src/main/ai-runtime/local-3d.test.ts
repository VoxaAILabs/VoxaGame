import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { AiSettingsSchema, DEFAULT_ACP_SETTINGS, type AiSettings } from "@pressmake/protocol";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { CodexCodingSession } from "@pressmake/agent";
import { DesktopAiRuntime, type MainAgentTurnRequest } from "../ai-runtime.js";
import { DesktopMediaExecutor } from "./media-execution.js";
import { resolveLocalChat } from "./provider-sessions.js";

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
  for (const key of ["hostToolCallbacks", "initialSnapshot", "serverPool", "skills"]) expect(session.options[key]).toBeUndefined();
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
    await expect(invoke()).rejects.toThrow("MODEL_FAILED");
    saved.codex.serviceTier = "fast";
    runtime.releaseTurnPin("job");
    await expect(invoke()).rejects.toThrow("MODEL_FAILED");
    expect(run).toHaveBeenCalledTimes(1);
  } finally { await runtime.disposeAll(); await rm(dir, { recursive: true, force: true }); }
});
