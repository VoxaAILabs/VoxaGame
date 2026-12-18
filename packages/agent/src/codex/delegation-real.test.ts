import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { CODEX_NO_DELEGATION, CodexAppServer, consultationStartupArgs } from "./app-server.js";
import { buildExecutionPolicy, executionPolicyArgs, matchesExecutionPolicy } from "./execution-policy.js";
import { checkDiagnosticManifest, supportsRepairAssistance, verifyAssistanceThread } from "./repair-assistance.js";

// Renders the local tool manifest only. No thread, credentials, network or model.
const binary = "/opt/homebrew/bin/codex";
it.skipIf(process.platform !== "darwin" || !existsSync(binary))("checks the 0.178 delegation switches against visible tools", async ctx => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "codex-tools-"));
  try {
    const run = (...args: string[]) => execFileSync("/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)(deny network*)", binary, ...args], {
        cwd, encoding: "utf8", env: { HOME: cwd, CODEX_HOME: cwd, TMPDIR: cwd, PATH: "/opt/homebrew/bin:/usr/bin:/bin" },
      });
    if (!/\b0\.178\.0\b/.test(run("--version"))) return ctx.skip();
    const tools = (settings: Record<string, boolean>) => {
      const manifest: { type: string; tools?: { name: string; tools?: { name: string }[] }[] }[] = JSON.parse(
        run("debug", "prompt-input", ...Object.entries(settings).flatMap(([key, value]) => ["-c", key + "=" + value]), "offline"));
      return manifest.filter(m => m.type === "additional_tools").flatMap(m => m.tools ?? [])
        .flatMap(group => [group.name, ...group.tools?.map(t => t.name) ?? []]);
    };
    expect(tools({ "features.multi_agent": false, "features.multi_agent_v2": false })).toContain("spawn_agent");
    expect(tools({ ...CODEX_NO_DELEGATION, "features.multi_agent_v2": true })).toContain("spawn_agent");
    const closed = tools(CODEX_NO_DELEGATION);
    expect(closed.length).toBeGreaterThan(0);
    expect(closed).not.toContain("spawn_agent");
    expect(closed).not.toContain("collaboration");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "darwin" || !existsSync(binary))("checks the disposable process and ephemeral profile without a model turn", async ctx => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "codex-policy-")));
  const cwd = path.join(root, "empty");
  const temp = path.join(root, "tmp");
  const home = path.join(root, "home");
  let server: CodexAppServer | undefined;
  try {
    for (const dir of [cwd, temp, home]) await mkdir(dir, { mode: 0o700 });
    const policy = buildExecutionPolicy({ platform: process.platform, mode: "text", blind: true, refinement: false,
      cwd, temp, denies: [home], networkAllowed: false });
    const env = { HOME: root, CODEX_HOME: home, TMPDIR: temp, PATH: "/opt/homebrew/bin:/usr/bin:/bin" };
    const wrapper = { command: "/usr/bin/sandbox-exec", args: ["-p", "(version 1)(allow default)(deny network*)", binary] };
    if (!/\b0\.178\.0\b/.test(execFileSync(wrapper.command, [...wrapper.args, "--version"], { cwd, env, encoding: "utf8" }))) {
      return ctx.skip();
    }
    server = new CodexAppServer(binary, cwd, env, {}, { ...wrapper, args: [...wrapper.args, "app-server"] }, policy);
    expect((await server.initialize()).userAgent).toMatch(/^pressmake\/0\.178\.0 /);
    const { config } = await server.request<{ config: Record<string, unknown> }>("config/read", { cwd });
    expect(matchesExecutionPolicy(config, policy)).toBe(true);
    expect(supportsRepairAssistance(config)).toBe(true);
    const started = await server.request<{ thread: { id: string } }>("thread/start", {
      cwd, ephemeral: true, approvalPolicy: "never", permissions: policy.profile, dynamicTools: [],
      allowProviderModelFallback: false, modelProvider: "openai", useSearchMcp: false,
      config: { ...CODEX_NO_DELEGATION, permissions: policy.permissions, default_permissions: policy.profile,
        "features.browser_use": false, "features.computer_use": false, "features.in_app_browser": false },
    });
    expect(started).toMatchObject({ approvalPolicy: "never", instructionSources: [], cwd, thread: { cwd },
      sandbox: { type: "readOnly", networkAccess: false }, activePermissionProfile: { id: policy.profile } });
    // The CLI renders an exec wrapper exposing patch/MCP tools even though
    // the supplied profile is read-only. It cannot be used for diagnosis.
    const flags = await server.request<{ data: { name: string; enabled: boolean }[] }>(
      "experimentalFeature/list", { threadId: started.thread.id, limit: 200 });
    expect(flags.data.find(f => f.name === "unified_exec")?.enabled).toBe(true);
    await expect(verifyAssistanceThread(server, started.thread.id, cwd)).rejects.toThrow(/read-only assistance/);
    const roster = () => execFileSync(wrapper.command, [...wrapper.args, "debug", "prompt-input",
      ...Object.keys(CODEX_NO_DELEGATION).flatMap(key => ["-c", key + "=false"]),
      ...consultationStartupArgs, ...executionPolicyArgs(policy), "offline"], { cwd, env, encoding: "utf8" });
    const manifest = roster();
    expect(manifest.includes("### `apply_patch`")).toBe(true);
    expect(manifest.includes("### `read_mcp_resource`")).toBe(true);
    expect(await checkDiagnosticManifest(binary, "gpt-6.3-astra", policy, env, new AbortController().signal)).toBe(false);
    const personal = path.join(home, "skills", "personal");
    await mkdir(personal, { recursive: true });
    await writeFile(path.join(personal, "SKILL.md"), "---\nname: personal\ndescription: synthetic canary\n---\nprivate");
    expect(roster().includes("personal/SKILL.md")).toBe(true);
    await server.request("skills/list", { cwds: [cwd], forceReload: true });
    await expect(verifyAssistanceThread(server, started.thread.id, cwd)).rejects.toThrow(/skill isolation/);
  } finally {
    await server?.stop();
    await rm(root, { recursive: true, force: true });
  }
});
