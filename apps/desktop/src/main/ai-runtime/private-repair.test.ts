import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CodexServerPool, type CodexAppServer } from "@pressmake/agent";
import { LocalCasStore } from "@pressmake/core";
import type { ProjectMeta } from "@pressmake/protocol";
import { DesktopAiRuntime, type MainAgentTurnRequest } from "../ai-runtime.js";

let root: string;
vi.mock("electron", () => ({ app: { getPath: () => root } }));
let runtime: DesktopAiRuntime;
afterEach(async () => {
  await runtime?.disposeAll();
  vi.restoreAllMocks();
  if (root) await rm(root, { recursive: true, force: true });
});

async function setup(engineId: ProjectMeta["engineId"] = "three-3d", explicit?: string) {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "author-")));
  const run = path.join(root, "run-1-" + randomUUID());
  const workspaceDir = path.join(run, "work");
  const privateTmpDir = path.join(run, "tmp");
  for (const dir of [run, workspaceDir, privateTmpDir]) await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(workspaceDir, "scene.ts"), "export {}");
  const store = new LocalCasStore(root);
  const digest = () => store.computeSourceDigest(workspaceDir);
  const calls: { method: string; params: Record<string, any> }[] = [];
  const service = { account: "author", model: "cli-selected", reroute: "", reject: false };
  vi.spyOn(CodexServerPool.prototype, "acquire").mockImplementation(async ({ handlers, executionPolicy }) => {
    const policy = executionPolicy!(privateTmpDir);
    const server = {
      isClosed: () => false, stop: async () => {}, sanitize: (s: string) => s,
      probeExecutionLease: async () => ({ model_provider: "fixture" }),
      request: async (method: string, params: Record<string, any>) => {
        calls.push({ method, params });
        if (method === "account/read") return { userId: service.account, account: { type: "chatgpt" } };
        if (method === "model/list") return { data: [{ id: service.model, isDefault: true }] };
        if (method === "thread/fork" && service.reject) throw new Error("fork rejected");
        if (method === "thread/start" || method === "thread/fork") return {
          model: params.model ?? service.model, modelProvider: "fixture",
          thread: { id: randomUUID(), cwd: params.cwd }, approvalPolicy: "never",
          activePermissionProfile: { id: policy.profile }, sandbox: { type: "workspaceWrite",
            writableRoots: [params.cwd, privateTmpDir], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
        };
        if (method === "turn/start") {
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
  const settings = { activeEngine: "codex-cli", codex: { enabled: true, binaryPath: process.execPath,
    ...(explicit ? { modelId: explicit, reasoningEffort: "xhigh", serviceTier: "fast" } : {}) } };
  await writeFile(settingsFilePath, JSON.stringify(settings));
  runtime = new DesktopAiRuntime({ listConfiguredProviders: async () => [], getSecret: async () => null } as
    ConstructorParameters<typeof DesktopAiRuntime>[0], { settingsFilePath, blenderExecutor: null });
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
        jobId: "job", depthMode: "auto-refine" },
    },
  };
  const invoke = () => runtime.runAgentTurn(params, () => {}, new AbortController().signal,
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
    return first;
  };
  const rpc = (method: string) => calls.filter(c => c.method === method).map(c => c.params);
  return { params, invoke, prepare, service, rpc, settings };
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
