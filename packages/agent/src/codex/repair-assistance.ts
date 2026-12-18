import { mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import {
  CODEX_ISOLATION_CONFIG, CODEX_NO_DELEGATION, CodexRpcError, asRecord, isCodexDelegation, requireCodexReadOnlySandbox,
  type CodexAppServer, type CodexAppServerHandlers,
} from "./app-server.js";
import { diagnosisInstructions } from "./repair-diagnosis.js";
import { codexAccountIdentity } from "./repair.js";

const profile = "pressmake-diagnosis";
const disabled = ["multi_agent", "multi_agent_v2", "shell_tool", "apps", "plugins", "hooks", "image_generation",
  "code_mode", "code_mode_host", "view_image", "browser_use", "computer_use", "in_app_browser", "remote_plugin",
  "sleep_tool", "js_repl", "shell_snapshot", "skill_mcp_dependency_install"];
const empty = (value: unknown) => Array.isArray(value) && value.length === 0;
const blank = (value: unknown) => value == null || Boolean(asRecord(value) && !Object.keys(value as object).length);
const tierMatches = (expected: string | undefined, reported: unknown) =>
  !expected || expected === reported || (expected === "fast" && reported === "priority");

function requireSafe(condition: unknown): asserts condition {
  if (!condition) throw new Error("Unverified Codex diagnostic isolation");
}

async function inspect(server: CodexAppServer, cwd: string, account?: string) {
  const { config: cfg, origins } = await server.request<{
    config?: Record<string, unknown>; origins?: Record<string, { name?: { type?: string } }>;
  }>("config/read", { cwd }, 10_000);
  const features = asRecord(cfg?.features);
  // Reject inherited instructions, transports and user/project policy. Only
  // inert trust metadata and the existing model selection may be inherited.
  requireSafe(cfg && origins && Object.entries(origins).every(([key, origin]) =>
    origin.name?.type === "sessionFlags" ||
    /^(model|model_reasoning_effort|service_tier|projects\..+\.trust_level)$/.test(key)));
  requireSafe(asRecord(cfg.agents)?.enabled === false && features?.multi_agent === false &&
    features.multi_agent_v2 === false && (!cfg.model_provider || cfg.model_provider === "openai") &&
    cfg.model_reasoning_effort !== "ultra" && !cfg.profile && !cfg.openai_base_url &&
    (!cfg.chatgpt_base_url || cfg.chatgpt_base_url === "https://chatgpt.com/backend-api/") &&
    !cfg.instructions && !cfg.developer_instructions && !cfg.base_instructions && !cfg.model_instructions_file &&
    !cfg.hooks && !cfg.skills && (!cfg.notify || empty(cfg.notify)) &&
    [cfg.mcp_servers, cfg.plugins, cfg.model_providers].every(blank));
  if (account) requireSafe(await codexAccountIdentity(server, cfg) === account);
  const skills = await server.request<{
    data?: { cwd: string; errors?: unknown[]; skills?: { path: string; scope: string; pluginId?: string | null }[] }[];
  }>("skills/list", { cwds: [cwd], forceReload: true }, 10_000);
  const entry = skills.data?.[0];
  requireSafe(entry && skills.data?.length === 1 && entry.cwd === cwd && empty(entry.errors) && Array.isArray(entry.skills));
  return entry.skills.map(skill => {
    requireSafe(skill.scope === "system" && !skill.pluginId && typeof skill.path === "string" && path.isAbsolute(skill.path));
    return { path: skill.path, enabled: false };
  });
}

function checkThread(raw: unknown, id: string, cwd: string, { model, effort }: SessionOptions) {
  const t = asRecord(raw);
  requireSafe(t && t.id === id && t.cwd === cwd && t.model === model && t.modelProvider === "openai" &&
    (!effort || t.reasoningEffort === effort) && t.reasoningEffort !== "ultra" &&
    t.ephemeral === true && empty(t.environments) && empty(t.turns) && t.path == null &&
    t.forkedFromId == null && t.parentThreadId == null && t.attachedToThreadId == null && t.projectId == null);
}

interface SessionOptions {
  model: string;
  account?: string;
  tier?: string;
  effort?: string;
  signal: AbortSignal;
  protectedIds: readonly (string | null)[];
}

/** The main process owns an exclusive server lease. This thread receives
 * neither an execution environment nor a runtime workspace. The global
 * unified_exec feature bit is a transport capability, not a shell grant. */
export async function withDiagnosticThread<T>(server: CodexAppServer, cwd: string, options: SessionOptions,
  body: (threadId: string) => Promise<T>): Promise<T> {
  const { model, account, signal, tier, effort } = options;
  requireSafe(effort !== "ultra");
  signal.throwIfAborted();
  const skillConfig = await inspect(server, cwd, account);
  signal.throwIfAborted();
  const result = await server.request<{
    thread?: { id?: string }; activePermissionProfile?: { id?: string; extends?: unknown };
    sandbox?: { type?: string; networkAccess?: boolean; writableRoots?: unknown };
    cwd?: string; model?: string; modelProvider?: string; approvalPolicy?: string; serviceTier?: string;
    instructionSources?: string[]; runtimeWorkspaceRoots?: unknown[];
  }>("thread/start", {
    cwd, ephemeral: true, approvalPolicy: "never", approvalsReviewer: "user", permissions: profile,
    environments: [], runtimeWorkspaceRoots: [], selectedCapabilityRoots: [], dynamicTools: [],
    model, modelProvider: "openai", allowProviderModelFallback: false, ...(tier ? { serviceTier: tier } : {}),
    baseInstructions: diagnosisInstructions, developerInstructions: diagnosisInstructions, useSearchMcp: false,
    config: {
      default_permissions: profile, ...(effort ? { model_reasoning_effort: effort } : {}),
      permissions: { [profile]: { filesystem: { ":root": "none" }, network: { enabled: false } } },
      ...CODEX_ISOLATION_CONFIG, ...CODEX_NO_DELEGATION,
      ...Object.fromEntries(disabled.map(key => ["features." + key, false])),
      "features.unified_exec": false, "features.apply_patch_freeform": false, "skills.config": skillConfig,
      web_search: "disabled", project_root_markers: [], notify: [],
      include_environment_context: false, include_apps_instructions: false,
    },
  }, 20_000).catch(async error => {
    // Only an explicit rejection rules out a live, unaddressable thread.
    if (!(error instanceof CodexRpcError)) await server.stop();
    throw error;
  });
  const id = result?.thread?.id;
  if (typeof id !== "string" || !id || options.protectedIds.includes(id)) {
    await server.stop();
    throw new Error("Unverified diagnostic thread identity");
  }
  try {
    requireCodexReadOnlySandbox(result, profile);
    requireSafe(result.activePermissionProfile?.extends == null &&
      (result.sandbox?.writableRoots == null || empty(result.sandbox.writableRoots)) &&
      result.cwd === cwd && result.model === model && result.modelProvider === "openai" &&
      result.approvalPolicy === "never" && tierMatches(tier, result.serviceTier) &&
      empty(result.instructionSources) && empty(result.runtimeWorkspaceRoots));
    checkThread(result.thread, id, cwd, options);
    const mcp = await server.request<{ data?: unknown[]; nextCursor?: string | null }>(
      "mcpServerStatus/list", { threadId: id }, 10_000);
    requireSafe(empty(mcp.data) && mcp.nextCursor == null);
    const { data } = await server.request<{ data?: { name: string; enabled: boolean }[] }>(
      "experimentalFeature/list", { threadId: id, limit: 250 }, 10_000);
    requireSafe(Array.isArray(data) && disabled.every(name =>
      data.some(f => f.name === name) && data.every(f => f.name !== name || f.enabled === false)));
    const read = await server.request<{ thread?: unknown }>("thread/read", { threadId: id, includeTurns: false }, 10_000);
    checkThread(read.thread, id, cwd, options);
    if (account) {
      const current = await inspect(server, cwd, account);
      requireSafe(JSON.stringify(current) === JSON.stringify(skillConfig));
    }
    signal.throwIfAborted();
    return await body(id);
  } finally {
    if (!server.isClosed()) {
      const removed = await server.request<{ status: string }>("thread/unsubscribe", { threadId: id }, 5_000).catch(() => null);
      if (removed?.status !== "unsubscribed" && removed?.status !== "notLoaded") {
        await server.stop();
        throw new Error("Diagnostic thread did not close");
      }
    }
  }
}

export async function probeDiagnosticThread(server: CodexAppServer, root: string, model: string,
  settings: Pick<SessionOptions, "effort" | "tier"> = {}) {
  const cwd = await mkdtemp(path.join(await realpath(root), "diagnostic-probe-"));
  try {
    return await withDiagnosticThread(server, cwd, {
      model, ...settings, signal: new AbortController().signal, protectedIds: [],
    }, async () => true);
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

interface ConsultationOptions extends SessionOptions {
  account: string;
  verifyDraft(): Promise<void>;
  root: string;
  task: string;
  stagedRoot?: string;
  authorHandlers: CodexAppServerHandlers;
}

/** One text request, with an isolated event sink. The author has not yet
 * sent its turn. No helper request can reach a registered workspace tool. */
export async function consultRepair(server: CodexAppServer, options: ConsultationOptions) {
  const { signal, account, model, task, effort, tier, stagedRoot } = options;
  const cwd = await mkdtemp(path.join(await realpath(options.root), "diagnosis-"));
  let threadId: string | undefined;
  let turnId: string | undefined;
  let violation = false;
  let completed = false;
  let resolve!: (success: boolean) => void;
  const done = new Promise<boolean>(settle => { resolve = settle; });
  const result = { submitted: false, finalText: "", inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  const early: [string, Record<string, unknown>][] = [];
  let answer = "";
  const reject = () => { violation = true; resolve(false); };
  const onNotification = (method: string, params: Record<string, unknown>) => {
    if (method === "account/updated" || isCodexDelegation(method, params)) {
      reject();
      void server.stop();
      return;
    }
    if (!threadId || params.threadId !== threadId || !result.submitted || completed) return;
    if (method === "model/rerouted" || method === "thread/settings/updated") return reject();
    const turn = asRecord(params.turn);
    const id = turn?.id ?? params.turnId;
    if (!turnId) {
      if (early.length >= 128) return reject();
      early.push([method, params]);
      return;
    }
    if (id !== turnId) return;
    const allowed = (item: unknown) =>
      ["userMessage", "agentMessage", "reasoning"].includes(String(asRecord(item)?.type));
    if (method === "item/started" || method === "item/completed") {
      if (!allowed(params.item)) return reject();
      const item = asRecord(params.item);
      if (method === "item/completed" && item?.type === "agentMessage" &&
          item.phase !== "commentary" && typeof item.text === "string") answer = item.text;
    }
    if (method === "thread/tokenUsage/updated") {
      const tokens = asRecord(params.tokenUsage);
      const usage = asRecord(tokens?.total ?? tokens?.last);
      for (const key of ["inputTokens", "outputTokens", "cachedInputTokens"] as const) {
        const value = usage?.[key];
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) result[key] = value;
      }
    }
    if (method === "turn/completed") {
      completed = true;
      resolve(turn?.status === "completed" && (!Array.isArray(turn.items) || turn.items.every(allowed)));
    }
  };
  server.setHandlers({
    onNotification, onExit: reject,
    onServerRequest: async () => { reject(); throw new Error("No diagnostic tools or approvals"); },
  });
  signal.addEventListener("abort", reject, { once: true });
  const setSkills = (extraRoots: string[]) => server.request("skills/extraRoots/set", { extraRoots }, 10_000);
  try {
    if (stagedRoot) await setSkills([]);
    await withDiagnosticThread(server, cwd, options, async id => {
      threadId = id;
      await options.verifyDraft();
      requireSafe(!violation);
      signal.throwIfAborted();
      result.submitted = true;
      try {
        const response = await server.request<{ turn?: { id?: string } }>("turn/start", {
          threadId, environments: [], runtimeWorkspaceRoots: [], approvalPolicy: "never", permissions: profile,
          model, ...(effort ? { effort } : {}), ...(tier ? { serviceTier: tier } : {}),
          input: [{ type: "text", text: task, text_elements: [] }],
        }, 20_000);
        turnId = response?.turn?.id;
        requireSafe(typeof turnId === "string" && turnId);
        for (const [method, params] of early) onNotification(method, params);
        if (await done && !violation && !signal.aborted && answer.length <= 256) {
          await inspect(server, cwd, account);
          if (!signal.aborted && !violation) result.finalText = answer;
        }
      } finally {
        if (!completed && !server.isClosed()) {
          if (!turnId) await server.stop();
          else await server.request("turn/interrupt", { threadId, turnId }, 3_000).catch(() => server.stop());
        }
      }
    });
  } catch {
    // Never retry a request that might already have reached the provider.
    result.finalText = "";
  } finally {
    signal.removeEventListener("abort", reject);
    if (stagedRoot && !server.isClosed()) await setSkills([stagedRoot]).catch(() => server.stop());
    server.setHandlers(options.authorHandlers);
    await rm(cwd, { recursive: true, force: true });
  }
  return result;
}
