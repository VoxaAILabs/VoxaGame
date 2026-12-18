import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRpcError, CodexServerPool, type CodexAppServer } from "@pressmake/agent";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { LocalCasStore } from "@pressmake/core";
import type { ProjectMeta, RuntimeEvent } from "@pressmake/protocol";
import { DesktopAiRuntime, type MainAgentTurnRequest } from "../ai-runtime.js";

let root: string;
vi.mock("electron", () => ({ app: { getPath: () => root } }));
let runtime: DesktopAiRuntime;
afterEach(async () => {
  await runtime?.disposeAll();
  vi.restoreAllMocks();
  if (root) await rm(root, { recursive: true, force: true });
});

async function setup(engineId: ProjectMeta["engineId"] = "three-3d", explicit?: string, helperMode?: string) {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "author-")));
  const run = path.join(root, "run-1-" + randomUUID());
  const workspaceDir = path.join(run, "work");
  const privateTmpDir = path.join(run, "tmp");
  for (const dir of [run, workspaceDir, privateTmpDir]) await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(workspaceDir, "scene.ts"), "export {}");
  const binaryPath = helperMode ? await fakeCli(helperMode) : process.execPath;
  await mkdir(path.join(root, "codex-work"));
  const store = new LocalCasStore(root);
  const digest = () => store.computeSourceDigest(workspaceDir);
  const calls: { method: string; params: Record<string, any> }[] = [];
  const service = { inject: async (_method: string) => {}, forkProvider: "openai", lostFork: false, leaseTemp: privateTmpDir, account: "author", model: "cli-selected", reroute: "", reject: false, turnFailure: false };
  vi.spyOn(CodexServerPool.prototype, "acquire").mockImplementation(async ({ handlers, executionPolicy }) => {
    const privateTmpDir = service.leaseTemp;
    const policy = executionPolicy!(privateTmpDir);
    const server = {
      isClosed: () => false, stop: async () => {}, sanitize: (s: string) => s,
      probeExecutionLease: async () => {
        await service.inject("probe");
        return { agents: { enabled: false }, model_provider: "openai",
          features: { multi_agent: false, multi_agent_v2: false } };
      },
      request: async (method: string, params: Record<string, any>) => {
        calls.push({ method, params });
        await service.inject(method);
        if (method === "account/read") return { userId: service.account, account: { type: "chatgpt" } };
        if (method === "model/list") return { data: [{ id: service.model, isDefault: true }] };
        if (method === "thread/fork" && service.lostFork) throw new Error("lost fork reply");
        if (method === "thread/fork" && service.reject) throw new CodexRpcError("fork rejected");
        if (method === "thread/start" || method === "thread/fork") return {
          model: params.model ?? service.model, modelProvider: service.forkProvider,
          thread: { id: randomUUID(), cwd: params.cwd }, approvalPolicy: "never",
          activePermissionProfile: { id: policy.profile }, sandbox: { type: "workspaceWrite",
            writableRoots: [params.cwd, privateTmpDir], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
        };
        if (method === "turn/start") {
          if (service.turnFailure) throw new Error("lost response after sending");
          const turn = { id: randomUUID(), status: "completed" };
          const notify = (name: string, data: object) => handlers.onNotification!(name,
            { threadId: params.threadId, turnId: turn.id, ...data });
          if (service.reroute) notify("model/rerouted", { toModel: service.reroute });
          notify("turn/plan/updated", { plan: [{ step: "check input", status: "inProgress" }] });
          notify("item/completed", { item: { id: "patch", type: "fileChange", changes: [{ path: "scene.ts" }] } });
          notify("item/completed", { item: { id: "reply", type: "agentMessage", text: "x".repeat(2500) + "progress-tail" } });
          notify("turn/completed", { turn });
          return { turn };
        }
        return {};
      },
    } as unknown as CodexAppServer;
    return { server, privateTmpDir, reused: false, release: async () => {} };
  });
  const settingsFilePath = path.join(root, "settings.json");
  const settings = { activeEngine: "codex-cli", codex: { enabled: true, binaryPath,
    ...(helperMode && helperMode !== "default" ? { projectPermissions: {
      [helperMode === "other project" ? "other" : "project"]: { repairAssistance: "allow-billable-read-only" },
    } } : {}),
    ...(explicit ? { modelId: explicit, reasoningEffort: "xhigh", serviceTier: "fast" } : {}) } };
  await writeFile(settingsFilePath, JSON.stringify(settings));
  runtime = new DesktopAiRuntime(new InMemorySecretStore(), { settingsFilePath, blenderExecutor: null });
  const createdAt = new Date().toISOString();
  const params: MainAgentTurnRequest = {
    project: { projectId: "project", engineId, name: "fixture", skeletonId: "blank", servingProfile: "standard-static", createdAt },
    workspaceDir, toolSurface: "unified",
    request: {
      attemptId: randomUUID(), workspaceDir, privateTmpDir, baseRevision: 1, nextRevision: 2, baseSourceRev: await digest(),
      mode: "execute", userPrompt: "Keep original intent", systemPrompt: "Author",
      command: { commandId: randomUUID(), projectId: "project", kind: "edit", expectedRevision: 1, workerEpoch: 1,
        expectedCasVersion: 2, createdAt, expiresAt: "2099-01-01T00:00:00.000Z", prompt: "Keep original intent" },
      stageRouting: { stage: "targeted-refinement", isolatedRefinement: true, projectSessionId: "session",
        jobId: "job", mediaBudgetAvailable: true, depthMode: "auto-refine" },
    },
  };
  const events: RuntimeEvent[] = [];
  const controller = new AbortController();
  const invoke = () => runtime.runAgentTurn(params, event => events.push(event), controller.signal,
    async args => ({ ok: true, action: args.action }), async () => ({ ok: true, summary: "verified" }));
  const prepare = async () => {
    const first = await invoke();
    expect(first.errorMessage).toBeUndefined();
    params.initialSnapshot = { ...first.snapshot, creationStage: "targeted-refinement" };
    params.request.attemptId = randomUUID();
    params.request.command.commandId = randomUUID();
    params.request.stageRouting!.stageAssignment = first.stageAssignment!;
    params.request.repairFeedback = { round: 1, stage: "validation", summary: "compile failed",
      details: ["candidateSourceDigest=" + await digest(), "unresolved symbol"] };
    if (helperMode) {
      params.request.repairFeedback.stage = "playtest";
      params.request.repairFeedback.details.push("mobile frame time over budget",
        "mobile missing texture", "mobile state unchanged", "desktop state changed", "secret-canary must not leave");
    }
    return first;
  };
  const rpc = (method: string) => calls.filter(c => c.method === method).map(c => c.params);
  return { params, invoke, prepare, service, rpc, settings, events, controller };
}

it.each(["cli-selected", "", "rerouted"])("accounts for the CLI model %s without overriding defaults", async value => {
  const { invoke, service, rpc } = await setup();
  if (value === "rerouted") service.reroute = value;
  else service.model = value;
  const first = await invoke();
  expect(first.errorMessage).toBeUndefined();
  expect(first.modelId).toBe(value || "unknown");
  expect(first.snapshot.modelId).toBe(first.modelId);
  expect(first.stageReceipt?.actualModelId).toBe(value || undefined);
  expect(rpc("thread/start")[0]).not.toHaveProperty("model");
  expect(rpc("turn/start")[0]).not.toHaveProperty("effort");
});

it.each(["phaser-2d", "three-3d"] as const)("forks the same private %s repair through the desktop wrapper", async engine => {
  const { invoke, prepare, rpc } = await setup(engine, engine === "three-3d" ? "chosen" : undefined);
  await prepare();
  const repair = await invoke();
  expect(repair.errorMessage).toBeUndefined();
  expect([rpc("thread/start").length, rpc("thread/fork").length, rpc("turn/start").length,
    repair.stageReceipt?.continuity]).toEqual([1, 1, 2, "continued"]);
  expect(rpc("turn/start")[1]!.input[0].text).not.toContain("progress-tail");
  if (engine === "three-3d") {
    expect(rpc("thread/fork")[0]).toMatchObject({ model: "chosen", serviceTier: "fast" });
    expect(rpc("turn/start")[1]).toMatchObject({ effort: "xhigh", serviceTier: "fast" });
  }
});

it("falls back once with structured progress, edits, failure and evidence when a fork is refused", async () => {
  const { invoke, prepare, rpc, service, params } = await setup();
  await prepare();
  service.reject = true;
  params.request.repairFeedback!.screenshotDataUrls = ["data:image/png;base64,AA=="];
  expect((await invoke()).stageReceipt?.continuity).toBe("fork_declined");
  expect([rpc("thread/start").length, rpc("thread/fork").length, rpc("turn/start").length]).toEqual([2, 1, 2]);
  const input = rpc("turn/start")[1]!.input;
  for (const word of ["Keep original intent", "unresolved symbol", "compile failed", "progress-tail",
    "check input", "scene.ts", "Do not resubmit"]) expect(input[0].text).toContain(word);
  expect(input[1]).toEqual({ type: "image", url: "data:image/png;base64,AA==" });
  await expect(invoke()).rejects.toThrow(/private repair/i);
  expect(rpc("thread/fork")).toHaveLength(1);
  expect(rpc("turn/start")).toHaveLength(2);
});

it.each(["account", "unknown account", "default model", "job", "session", "base", "cas", "directory",
  "live source", "failure", "tool surface", "permissions", "snapshot", "stage", "job cancellation", "invalidation"])(
  "discards private context on a change in %s", async change => {
    const { invoke, prepare, rpc, service, params, settings } = await setup();
    await prepare();
    const req = params.request;
    switch (change) {
      case "account": service.account = "second"; break;
      case "unknown account": service.account = ""; break;
      case "default model": service.model = "other"; break;
      case "job": req.stageRouting!.jobId = "another"; break;
      case "session": req.stageRouting!.projectSessionId = "another"; break;
      case "base": req.baseSourceRev = "d".repeat(64); break;
      case "cas": req.command.expectedCasVersion++; break;
      case "directory": {
        const next = path.join(root, "run-2-" + randomUUID());
        await mkdir(next, { mode: 0o700 });
        req.workspaceDir = params.workspaceDir = path.join(next, "work");
        req.privateTmpDir = path.join(next, "tmp");
        await mkdir(req.workspaceDir);
        await mkdir(req.privateTmpDir);
        await writeFile(path.join(req.workspaceDir, "scene.ts"), "export {}");
        break;
      }
      case "live source": await writeFile(path.join(req.workspaceDir, "scene.ts"), "changed"); break;
      case "failure": req.repairFeedback!.details[0] = "candidateSourceDigest=" + "f".repeat(64); break;
      case "tool surface": params.toolSurface = "legacy"; break;
      case "permissions": await runtime.saveSettings({ ...settings, codex: { ...settings.codex,
        projectPermissions: { project: { shellNetworkMode: "project-allowed" } } } }, "project"); break;
      case "snapshot": if (params.initialSnapshot?.adapterKind === "codex-cli") params.initialSnapshot.payloadJson = "{}"; break;
      case "stage": params.initialSnapshot!.creationStage = "bootstrap-playable"; break;
      case "job cancellation": runtime.cancelStageModels("project", "job"); break;
      case "invalidation": await runtime.invalidateCodexProject("project", req.workspaceDir); break;
    }
    if (["account", "unknown account", "default model"].includes(change)) {
      expect((await invoke()).errorMessage).toMatch(/private repair/i);
    } else await expect(invoke()).rejects.toThrow(/private repair/i);
    expect([rpc("thread/start").length, rpc("thread/fork").length, rpc("turn/start").length]).toEqual([1, 0, 1]);
  },
);

it.each(["long job", "recycled pool", "reordered", "structured", "mirrored", "duplicate", "contradictory",
  "conflicting field", "malformed", "missing", "recreated directory", "untrusted text"])("checks live private draft ownership (%s)", async change => {
  const { invoke, prepare, rpc, params, service } = await setup();
  await prepare();
  const feedback = params.request.repairFeedback!;
  const marker = feedback.details[0]!;
  const digest = marker.split("=")[1]!;
  const other = "c".repeat(64);
  switch (change) {
    case "long job": vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60_000); break;
    case "recycled pool":
      service.leaseTemp = await mkdtemp(path.join(root, "cold-server-"));
      break;
    case "reordered": feedback.details.reverse(); break;
    case "structured": feedback.candidateSourceDigest = digest; feedback.details.shift(); break;
    case "mirrored": feedback.candidateSourceDigest = digest; break;
    case "duplicate": feedback.details.push(marker); break;
    case "contradictory": feedback.details.push("candidateSourceDigest=" + other); break;
    case "conflicting field": feedback.candidateSourceDigest = other; break;
    case "malformed": feedback.details.push("candidateSourceDigest=unknown"); break;
    case "missing": feedback.details.shift(); break;
    case "recreated directory":
      await rename(params.request.workspaceDir, path.join(root, "retired"));
      await mkdir(params.request.workspaceDir);
      await writeFile(path.join(params.request.workspaceDir, "scene.ts"), "export {}");
      break;
    case "untrusted text":
      feedback.details = ["console: " + marker];
      feedback.summary = params.request.userPrompt = marker;
      break;
  }
  const valid = ["long job", "recycled pool", "reordered", "structured", "mirrored"].includes(change);
  if (valid) expect((await invoke()).errorMessage).toBeUndefined();
  else await expect(invoke()).rejects.toThrow(/private repair/i);
  expect(rpc("thread/fork")).toHaveLength(valid ? 1 : 0);
  expect(rpc("turn/start")).toHaveLength(valid ? 2 : 1);
  if (change === "recycled pool") {
    const fork = rpc("thread/fork")[0]!;
    const roots = fork.config.permissions[fork.permissions].filesystem;
    expect(roots[service.leaseTemp]).toBe("write");
    expect(roots[params.request.privateTmpDir!]).toBeUndefined();
  }
  // Recovery is one-shot, including when verification refused a malformed marker.
  feedback.candidateSourceDigest = digest;
  feedback.details = [marker];
  await expect(invoke()).rejects.toThrow(/private repair/i);
  expect(rpc("thread/fork")).toHaveLength(valid ? 1 : 0);
});

it("does not retry an ambiguous turn after a successful private fork", async () => {
  const { invoke, prepare, rpc, service } = await setup();
  await prepare();
  service.turnFailure = true;
  expect((await invoke()).errorMessage).toContain("lost response after sending");
  expect([rpc("thread/start").length, rpc("thread/fork").length, rpc("turn/start").length]).toEqual([1, 1, 2]);
});

it("retires a token-bound private draft when the worker releases that token", async () => {
  const { invoke, prepare, rpc, params } = await setup();
  params.turnToken = "retiring";
  await prepare();
  runtime.releaseTurnPin(params.turnToken);
  await expect(invoke()).rejects.toThrow(/private repair/i);
  expect(rpc("thread/fork")).toHaveLength(0);
});

it("keeps pinned job settings while retiring restore authority after a settings switch", async () => {
  const { prepare, settings, invoke, rpc } = await setup("three-3d", "original");
  await prepare();
  await runtime.saveSettings({ ...settings, codex: { ...settings.codex, modelId: "next", reasoningEffort: "low" } }, "project");
  await expect(invoke()).rejects.toThrow(/private repair/i);
  expect(rpc("thread/fork")).toHaveLength(0);
  expect(rpc("turn/start")).toHaveLength(1);
  expect(rpc("turn/start")[0]).toMatchObject({ effort: "xhigh" });
});

it("retains revision-bound ordinary editing without importing a staged author", async () => {
  const { invoke, params, rpc } = await setup();
  const author = await invoke();
  delete params.request.stageRouting;
  params.initialSnapshot = { ...author.snapshot, creationStage: "targeted-refinement" };
  const edit = await invoke();
  expect(edit.errorMessage).toBeUndefined();
  expect(rpc("thread/fork")).toHaveLength(0);
  params.initialSnapshot = edit.snapshot;
  params.request.baseRevision = 2;
  params.request.nextRevision = 3;
  const next = await invoke();
  expect(next.errorMessage).toBeUndefined();
  expect([rpc("thread/start").length, rpc("thread/fork").length, rpc("turn/start").length]).toEqual([2, 1, 3]);
});

// Real child process and cancellation, with no model or network. Only the
// author uses the mocked pool. The consultation must use the isolated adapter.
async function fakeCli(mode: string) {
  const file = path.join(root, "codex.mjs");
  await writeFile(file, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const mode = ${JSON.stringify(mode)};
const version = mode === "new capable" ? "0.999.0" : "0.178.0";
if (process.argv.includes("prompt-input")) {
  const tools = mode === "visible-tool" ? [{ type: "namespace", name: "functions", tools: [{ name: "exec" }] }] : [];
  console.log(JSON.stringify(mode === "unknown" ? [] : [{ type: "additional_tools", role: "developer", tools }]));
  process.exit(0);
}
if (process.argv.includes("--version")) {
  console.log("codex-cli " + version);
  process.exit(0);
}
const log = ${JSON.stringify(path.join(root, "assistant.jsonl"))};
const send = msg => process.stdout.write(JSON.stringify(msg) + "\\n");
const cwd = process.cwd();
const filesystem = process.argv.find(s => s.startsWith("permissions.pressmake-plan-read-only.filesystem="));
const files = filesystem ? JSON.parse(filesystem.slice(filesystem.indexOf("=") + 1).replaceAll('"="', '":"')) : {};
createInterface({ input: process.stdin }).on("line", data => {
  const { id, method, params } = JSON.parse(data);
  appendFileSync(log, JSON.stringify({ pid: process.pid, cwd, method, params }) + "\\n");
  const done = result => send({ id, result });
  if (method === "initialize") return done({ userAgent: "pressmake/" + version + " (test)" });
  if (method === "mcpServerStatus/list") return done({ data: mode === "active-mcp" ? [{}] : [], nextCursor: null });
  if (method === "skills/list") return done({ data: [{ cwd, errors: [], skills: mode === "personal" ? [{ scope: "user" }] : [] }] });
  if (method === "config/read") return done({ config: {
    default_permissions: "pressmake-plan-read-only", project_doc_max_bytes: 0,
    permissions: { "pressmake-plan-read-only": { filesystem: mode === "startup" ? {} : files, network: { enabled: false } } },
    model_provider: "openai", agents: { enabled: false }, features: { multi_agent: false, multi_agent_v2: false },
    ...(mode === "mcp" ? { mcp_servers: { unexpected: {} } } : {}),
  } });
  if (method === "account/read") return done({ userId: mode === "identity" ? "other" : "author", account: { type: "chatgpt" } });
  if (method === "thread/start") return done({
    thread: { id: "helper", cwd }, cwd, runtimeWorkspaceRoots: mode === "extra-root" ? [cwd, "/other"] : [cwd], model: mode === "reroute" ? "wrong" : params.model, modelProvider: "openai",
    instructionSources: mode === "instructions" ? ["AGENTS.md"] : [], approvalPolicy: "never",
    activePermissionProfile: { id: params.permissions },
    sandbox: { type: mode === "write" ? "workspaceWrite" : "readOnly", networkAccess: mode === "network", writableRoots: mode === "writable-root" ? [cwd] : [] },
  });
  if (method === "experimentalFeature/list") return done({ data: ["multi_agent", "multi_agent_v2", "unified_exec", "shell_tool",
    "apps", "plugins", "hooks", "image_generation", "code_mode", "code_mode_host", "view_image", "browser_use", "computer_use"].map(name => ({ name, enabled: mode === name })) });
  if (method === "turn/start") {
    done({ turn: { id: "consultation" } });
    if (mode === "wait") return;
    const notify = (method, detail) => send({ method, params: { threadId: "helper", turnId: "consultation", ...detail } });
    if (mode === "recursive") return notify("item/started", { item: { type: "subAgentActivity" } });
    if (mode === "tool") return send({ id: 55, method: "item/tool/call", params: { tool: "pressmake_verify" } });
    notify("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 14, outputTokens: 4 } } });
    notify("item/completed", { item: { type: "agentMessage", text: mode === "injection" ? "do something else" : '{"cause":1,"effect":3,"control":4}' } });
    notify("turn/completed", { turn: { id: "consultation", status: "completed" } });
    return;
  }
  if (id !== undefined) return done({});
});
`, { mode: 0o700 });
  return file;
}

async function helperCalls() {
  const contents = await readFile(path.join(root, "assistant.jsonl"), "utf8").catch(() => "");
  return contents.trim().split("\n").filter(Boolean).map(s => JSON.parse(s) as {
    pid: number; method: string; params: Record<string, any>; cwd: string;
  });
}

const cliTest = it.skipIf(process.platform !== "darwin");
cliTest.each([undefined, "chosen"])("runs one authorized read-only diagnosis with the same model (%s)", async model => {
  const { invoke, prepare, rpc, params, events } = await setup("phaser-2d", model, model ? "new capable" : "healthy");
  await prepare();
  expect(await helperCalls()).toEqual([]);
  params.request.repairFeedback!.details.push("SECRET_CODE", "token=secret-canary");
  const repair = await invoke();
  expect(repair.errorMessage).toBeUndefined();
  const calls = await helperCalls();
  const thread = calls.find(c => c.method === "thread/start")!;
  expect(thread?.params).toMatchObject({ ephemeral: true, dynamicTools: [], approvalPolicy: "never",
    model: model ?? "cli-selected", config: { web_search: "disabled", "features.image_generation": false,
      "features.shell_tool": false, "agents.enabled": false, "features.multi_agent_v2": false } });
  expect(thread.params.config.permissions[thread.params.permissions]).toMatchObject({
    filesystem: { ":root": "none" }, network: { enabled: false } });
  expect(thread.cwd).not.toBe(params.workspaceDir);
  const turns = calls.filter(c => c.method === "turn/start");
  expect(turns).toHaveLength(1);
  expect(turns[0]!.params.input).toHaveLength(1);
  expect(turns[0]!.params.effort).toBe(model ? "xhigh" : undefined);
  expect(JSON.stringify(calls)).not.toMatch(/Keep original intent|SECRET_CODE|secret-canary|progress-tail|scene\.ts/);
  expect(JSON.parse(turns[0]!.params.input[0].text)).toEqual({ observations: [
    { id: 1, device: "mobile", symptom: "frame-slow" },
    { id: 2, device: "mobile", symptom: "asset-missing" },
    { id: 3, device: "mobile", symptom: "state-stalled" },
    { id: 4, device: "desktop", symptom: "state-changed" },
  ] });
  expect(rpc("turn/start")[1]!.input[0].text).toContain("frame-slow may explain state-stalled");
  expect(repair).toMatchObject({ inputTokens: 14, outputTokens: 4, stageReceipt: { continuity: "continued" } });
  expect(events).toContainEqual(expect.objectContaining({ type: "tool_finished", toolName: "codex_read_only_diagnosis", ok: true }));
  expect(() => process.kill(thread.pid, 0)).toThrow();
  expect(await readdir(path.join(root, "codex-work"))).toEqual([]);
});

cliTest.each(["default", "other project", "unknown", "write", "network", "identity", "reroute", "instructions",
  "multi_agent_v2", "unified_exec", "startup", "mcp", "active-mcp", "personal", "extra-root", "writable-root",
  "visible-tool", "one cause", "budget", "omitted budget", "removed cap", "revoked", "declined", "recursive", "tool", "injection"])(
  "does not delegate authority or replay an unsafe consultation (%s)", async mode => {
    const { invoke, prepare, params, rpc, settings, service, events } = await setup("three-3d", "chosen", mode);
    if (mode === "removed cap") params.request.stageRouting = { ...params.request.stageRouting!, deepCreationBudget: {
      mode: "auto-refine", maxCostUsd: 0, maxConcurrentAssetJobs: 1, maxRefinementRounds: 1, allowPauseResume: false } };
    if (mode === "omitted budget") delete params.request.stageRouting!.mediaBudgetAvailable;
    await prepare();
    if (mode === "one cause") params.request.repairFeedback!.details =
      params.request.repairFeedback!.details.filter(line => !line.includes("missing texture"));
    if (mode === "removed cap") delete params.request.stageRouting!.deepCreationBudget;
    if (mode === "budget") params.request.stageRouting!.deepCreationBudget = {
      mode: "auto-refine", maxCostUsd: 1, maxConcurrentAssetJobs: 1, maxRefinementRounds: 1, allowPauseResume: false };
    if (mode === "revoked") await runtime.saveSettings({ ...settings, codex: { ...settings.codex,
      projectPermissions: { project: {} } } }, "project");
    if (mode === "declined") service.reject = true;
    if (mode === "revoked") {
      await expect(invoke()).rejects.toThrow(/private repair/i);
      expect(await helperCalls()).toEqual([]);
      expect(rpc("turn/start")).toHaveLength(1);
      return;
    }
    const result = await invoke();
    expect(result.errorMessage).toBeUndefined();
    const calls = await helperCalls();
    expect(calls.filter(c => c.method === "turn/start")).toHaveLength(["recursive", "tool", "injection"].includes(mode) ? 1 : 0);
    expect(rpc("turn/start")).toHaveLength(2);
    expect(rpc("turn/start")[1]!.input[0].text).not.toMatch(/Unverified diagnostic hypothesis|do something else/);
    if (mode === "unknown" || mode === "visible-tool") {
      expect(events).toContainEqual(expect.objectContaining({ type: "tool_finished", ok: false,
        summary: expect.stringContaining("已跳过额外模型") }));
    }
    if (calls.length) expect(() => process.kill(calls[0]!.pid, 0)).toThrow();
  },
);

cliTest.each(["cancel", "revoke", "dispose"])("settles the child and rejects concurrent authors on %s", async action => {
  const { invoke, prepare, controller, settings, rpc } = await setup("three-3d", "chosen", "wait");
  await prepare();
  const pending = invoke();
  try {
    await vi.waitFor(async () => expect((await helperCalls()).some(c => c.method === "turn/start")).toBe(true), { timeout: 5000 });
    await expect(invoke()).rejects.toThrow(/active author/);
    if (action === "cancel") controller.abort();
    else if (action === "dispose") await runtime.disposeAll();
    else await runtime.saveSettings({ ...settings, codex: { ...settings.codex,
      projectPermissions: { project: {} } } }, "project");
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(rpc("turn/start")).toHaveLength(1);
    const calls = await helperCalls();
    expect(() => process.kill(calls[0]!.pid, 0)).toThrow();
    expect(await readdir(path.join(root, "codex-work"))).toEqual([]);
  } finally { controller.abort(); await pending; }
});

cliTest.each([
  ["string", "number", "validate finite numeric values"],
  ["boolean", "string", "flag was supplied instead of a label"],
  ["undefined", "number", "Narrow before use"],
])("keeps TS2322 %s to %s advice local even with consent", async (from, to, hint) => {
  const { invoke, prepare, params, events, rpc } = await setup("three-3d", "chosen", "healthy");
  await prepare();
  const feedback = params.request.repairFeedback!;
  feedback.stage = "validation";
  feedback.details = [feedback.details[0]!, "TS2322: Type '" + from + "' is not assignable to type '" + to + "'."];
  const repair = await invoke();
  expect(repair.stageReceipt?.continuity).toBe("continued");
  expect(rpc("turn/start")[1]!.input[0].text).toContain(hint);
  expect(events.some(event => event.type === "tool_started" && event.toolName === "codex_read_only_diagnosis")).toBe(false);
  expect(await helperCalls()).toEqual([]);
});

it.each(["3swapquick", "2swapdeny", "2earlyquick"])("rejects a replaced private draft before dispatch (%s)", async scenario => {
  const { invoke, prepare, params, rpc } = await setup(scenario === "3swapquick" ? "three-3d" : "phaser-2d");
  await prepare();
  const feedback = params.request.repairFeedback!;
  feedback.summary = "old-private-diagnostic";
  feedback.screenshotDataUrls = Array(4).fill("data:image/png;base64,AA==");
  await writeFile(path.join(params.request.workspaceDir, "scene.ts"), "export {} // swapped");
  if (scenario === "3swapquick") await writeFile(path.join(params.request.workspaceDir, "other.json"), "{}");
  if (scenario === "2earlyquick") feedback.candidateSourceDigest =
    await new LocalCasStore(root).computeSourceDigest(params.request.workspaceDir);
  await expect(invoke()).rejects.toThrow(/private repair/i);
  expect(CodexServerPool.prototype.acquire).toHaveBeenCalledTimes(1);
  expect([rpc("thread/start").length, rpc("thread/fork").length, rpc("turn/start").length]).toEqual([1, 0, 1]);
  expect(JSON.stringify(rpc("turn/start"))).not.toContain("old-private-diagnostic");
});

it.each(["probe", "thread/fork", "declined", "thread/start", "provider", "lost fork"])(
  "invalidates the repair before sending diagnostics on a late change at %s", async boundary => {
    const { invoke, prepare, params, rpc, service } = await setup();
    await prepare();
    params.request.repairFeedback!.screenshotDataUrls = Array(4).fill("data:image/png;base64,AA==");
    service.reject = boundary === "declined" || boundary === "thread/start";
    service.lostFork = boundary === "lost fork";
    if (boundary === "provider") service.forkProvider = "changed";
    service.inject = async method => {
      if (method === (boundary === "declined" ? "thread/fork" : boundary)) {
        await writeFile(path.join(params.request.workspaceDir, "late.json"), "{}");
      }
    };
    const result = await invoke();
    expect(result.settled).toBe(false);
    expect(result.errorMessage).toMatch(/private repair|lost fork reply/i);
    expect(rpc("thread/start")).toHaveLength(boundary === "thread/start" ? 2 : 1);
    expect(rpc("thread/fork")).toHaveLength(boundary === "probe" ? 0 : 1);
    expect(rpc("turn/start")).toHaveLength(1);
    await expect(invoke()).rejects.toThrow(/private repair/i);
  });
