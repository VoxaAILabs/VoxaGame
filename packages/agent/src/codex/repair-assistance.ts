import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { settleProcessGroup } from "../settle-process-group.js";
import { CODEX_NO_DELEGATION, consultationStartupArgs, asRecord, type CodexAppServer } from "./app-server.js";
import { executionPolicyArgs, type ExecutionPolicy } from "./execution-policy.js";

export function supportsRepairAssistance(cfg: Record<string, unknown> | undefined) {
  const features = asRecord(cfg?.features);
  return cfg && asRecord(cfg.agents)?.enabled === false && features?.multi_agent === false &&
    features.multi_agent_v2 === false && (!cfg.model_provider || cfg.model_provider === "openai") &&
    !cfg.profile && !cfg.openai_base_url && (!cfg.chatgpt_base_url || cfg.chatgpt_base_url === "https://chatgpt.com/backend-api/") &&
    !cfg.instructions && !cfg.developer_instructions && !cfg.base_instructions && !cfg.model_instructions_file &&
    !cfg.hooks && !cfg.skills && (!cfg.notify || Array.isArray(cfg.notify) && !cfg.notify.length) &&
    [cfg.mcp_servers, cfg.plugins, cfg.model_providers].every(table => !table || Object.keys(table).length === 0);
}

export async function verifyAssistanceThread(server: CodexAppServer, threadId: string, cwd: string) {
  const mcp = await server.request<{ data?: unknown[]; nextCursor?: string | null }>(
    "mcpServerStatus/list", { threadId }, 10_000);
  if (!Array.isArray(mcp.data) || mcp.data.length || mcp.nextCursor != null) throw new Error("Unverified MCP isolation");
  const skills = await server.request<{ data?: { cwd: string; errors?: unknown[]; skills?: { scope: string }[] }[] }>(
    "skills/list", { cwds: [cwd], forceReload: false }, 10_000);
  const entry = skills.data?.[0];
  if (!entry || skills.data?.length !== 1 || entry.cwd !== cwd || !Array.isArray(entry.errors) || entry.errors.length ||
      !Array.isArray(entry.skills) || entry.skills.some(skill => skill.scope !== "system")) {
    throw new Error("Unverified skill isolation");
  }
  const result = await server.request<{ data?: { name: string; enabled: boolean }[] }>(
    "experimentalFeature/list", { threadId, limit: 200 }, 10_000);
  const flags = new Map(result?.data?.map(flag => [flag.name, flag.enabled]));
  for (const name of ["multi_agent", "multi_agent_v2", "unified_exec", "shell_tool", "apps", "plugins", "hooks", "image_generation", "code_mode",
    "code_mode_host", "view_image", "browser_use", "computer_use"]) {
    if (flags.get(name) !== false) throw new Error("Unverified read-only assistance");
  }
}

// Feature switches and the top-level namespace names can both be misleading.
// Even an apparently generic "exec" namespace can expose apply_patch. Accept
// only an explicit empty model-visible catalog. Omission is not evidence.
export function toolFreeManifest(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  let catalogs = 0;
  for (const item of value) {
    const row = asRecord(item);
    if (row?.type === "message") continue;
    if (row?.type !== "additional_tools" || row.role !== "developer" ||
        !Array.isArray(row.tools) || row.tools.length !== 0) return false;
    catalogs++;
  }
  return catalogs === 1;
}

/** Offline capability probe, never a turn. A disposable identity-free home
 * checks the binary/model defaults. The authenticated thread must separately
 * prove its effective grants, instructions, feature flags, skills and MCP list. */
export async function checkDiagnosticManifest(executable: string, model: string, policy: ExecutionPolicy,
  env: Record<string, string>, signal: AbortSignal): Promise<boolean> {
  if (process.platform !== "darwin" || !/^[\w.-]{1,160}$/.test(model)) return false;
  const home = await mkdtemp(path.join(policy.temp, "probe-"));
  const codexHome = path.join(home, ".codex");
  try {
    await mkdir(codexHome, { mode: 0o700 });
    signal.throwIfAborted();
    const args = ["-p", "(version 1)(allow default)(deny network*)", executable, "debug", "prompt-input",
      ...Object.keys(CODEX_NO_DELEGATION).flatMap(name => ["-c", name + "=false"]),
      ...consultationStartupArgs, ...executionPolicyArgs(policy), "-c", "model=" + JSON.stringify(model), "offline"];
    const child = spawn("/usr/bin/sandbox-exec", args, {
      cwd: policy.cwd, detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: env.PATH || "/opt/homebrew/bin:/usr/bin:/bin", HOME: home, CODEX_HOME: codexHome, TMPDIR: home },
    });
    const stop = () => { if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ } };
    const cap = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    cap.addEventListener("abort", stop, { once: true });
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      const ok = await new Promise<boolean>(resolve => {
        child.stdout.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 2 * 1024 * 1024) stop();
          else chunks.push(chunk);
        });
        child.once("error", () => resolve(false));
        child.once("close", code => resolve(code === 0));
      });
      if (!ok || cap.aborted || bytes > 2 * 1024 * 1024) return false;
      try { return toolFreeManifest(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { return false; }
    } finally {
      cap.removeEventListener("abort", stop);
      await settleProcessGroup(child.pid);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
}
