import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { CODEX_NO_DELEGATION, CodexAppServer } from "./app-server.js";
import { buildExecutionPolicy, matchesExecutionPolicy } from "./execution-policy.js";
import { consultRepair, probeDiagnosticThread, withDiagnosticThread } from "./repair-assistance.js";
import { codexAccountIdentity } from "./repair.js";
import { diagnoseRepair, diagnosticTask, readAdvice } from "./repair-diagnosis.js";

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
    const closed = tools({ ...CODEX_NO_DELEGATION, "features.shell_tool": false, "features.unified_exec": false });
    expect(closed).toContain("exec");
    expect(closed).not.toContain("spawn_agent");
    expect(closed).not.toContain("collaboration");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

// A shell command explicitly requested by a client is stronger than normal
// model access. Use only a disposable, network-denied process and synthetic
// files. This deliberately tests both a positive and a negative control.
it.skipIf(process.platform !== "darwin" || !existsSync(binary))("removes execution environments from a sibling of a writable author", async ctx => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "codex-no-env-")));
  const cwd = path.join(root, "empty");
  const author = path.join(root, "author");
  const temp = path.join(root, "tmp");
  const home = path.join(root, "home");
  let server: CodexAppServer | undefined;
  try {
    for (const dir of [cwd, author, temp, home]) await mkdir(dir, { mode: 0o700 });
    await writeFile(path.join(author, "data"), "SYNTHETIC_OUTSIDE");
    const policy = buildExecutionPolicy({ platform: process.platform, mode: "execute", blind: false, refinement: true,
      cwd: author, temp, denies: [home], networkAllowed: false });
    const env = { HOME: root, CODEX_HOME: home, TMPDIR: temp, PATH: "/opt/homebrew/bin:/usr/bin:/bin" };
    const wrapper = { command: "/usr/bin/sandbox-exec", args: ["-p", "(version 1)(allow default)(deny network*)", binary] };
    if (!/\b0\.178\.0\b/.test(execFileSync(wrapper.command, [...wrapper.args, "--version"], { cwd, env, encoding: "utf8" }))) {
      return ctx.skip();
    }
    server = new CodexAppServer(binary, root, env, {}, { ...wrapper, args: [...wrapper.args, "app-server"] }, policy);
    await server.initialize();
    const { config } = await server.request<{ config: Record<string, unknown> }>("config/read", { cwd: author });
    expect(matchesExecutionPolicy(config, policy)).toBe(true);
    const primary = await server.request<{ model: string; thread: { id: string } }>("thread/start",
      { cwd: author, ephemeral: true, permissions: policy.profile, approvalPolicy: "never", dynamicTools: [] });
    const model = primary.model;
    const control = await server.request<{ thread: { id: string; environments: unknown[] } }>("thread/start",
      { cwd, model, ephemeral: true, approvalPolicy: "never", permissions: ":read-only", dynamicTools: [],
        config: { ...CODEX_NO_DELEGATION, "features.shell_tool": false, "features.unified_exec": false } });
    expect(control.thread.environments).toHaveLength(1);
    const shell = async (threadId: string, marker: string) => {
      const output: string[] = [];
      let settle!: (value: unknown) => void;
      const done = new Promise(resolve => { settle = resolve; });
      server!.setHandlers({ onNotification(method, params) {
        if (params.threadId !== threadId) return;
        if (method === "item/commandExecution/outputDelta") output.push(String(params.delta));
        if (method === "turn/completed") settle(params.turn);
      } });
      const quote = (file: string) => "'" + file.replaceAll("'", "'\\''") + "'";
      await server!.request("thread/shellCommand", { threadId, timeoutMs: 2000,
        command: "cat " + quote(path.join(author, "data")) + " && echo local > " + quote(path.join(cwd, marker)) +
          " && echo outside > " + quote(path.join(author, marker)) });
      return { turn: await done, output: output.join("") };
    };
    const positive = await shell(control.thread.id, "control");
    expect(positive.turn).toMatchObject({ status: "completed" });
    expect(positive.output).toContain("SYNTHETIC_OUTSIDE");
    expect([author, cwd].every(dir => existsSync(path.join(dir, "control")))).toBe(true);
    await rm(path.join(cwd, "control"));
    const opts = { model, protectedIds: [primary.thread.id], signal: new AbortController().signal };
    expect(await probeDiagnosticThread(server, root, model)).toBe(true);
    await withDiagnosticThread(server, cwd, opts, async id => {
      const flags = await server!.request<{ data: { name: string; enabled: boolean }[] }>(
        "experimentalFeature/list", { threadId: id, limit: 250 });
      expect(flags.data.find(f => f.name === "unified_exec")?.enabled).toBe(true);
      const negative = await shell(id, "forbidden");
      expect(negative.turn).toMatchObject({ status: "failed", error: { message: "shell is unavailable in this session" } });
      expect(negative.output).toBe("");
      expect([author, cwd].some(dir => existsSync(path.join(dir, "forbidden")))).toBe(false);
    });
    const stillAuthor = await server.request<{ thread: { environments: unknown[] } }>("thread/read", { threadId: primary.thread.id });
    expect(stillAuthor.thread.environments).toHaveLength(1);
    // Only the identity and provider answer are synthetic. The real CLI
    // handles configuration, skill discovery, isolation and thread cleanup.
    const rpc = server.request.bind(server);
    const handlers = vi.spyOn(server, "setHandlers");
    const intercepted = vi.spyOn(server, "request").mockImplementation(async (method, params, timeout) => {
      if (method === "account/read") return { userId: "synthetic", account: { type: "chatgpt" } };
      if (method !== "turn/start") return rpc(method, params, timeout);
      const notify = handlers.mock.calls.at(-1)![0].onNotification!;
      const correlation = { threadId: params?.threadId, turnId: "simulated" };
      notify("item/completed", { ...correlation, item: { type: "agentMessage", text: '{"cause":2,"effect":3,"control":4}' } });
      notify("turn/completed", { ...correlation, turn: { id: "simulated", status: "completed" } });
      return { turn: { id: "simulated" } };
    });
    const diagnosis = diagnoseRepair({ stage: "playtest", round: 1, summary: "synthetic",
      details: ["mobile frame time over budget", "mobile missing texture", "mobile state unchanged", "desktop state changed"] });
    const account = await codexAccountIdentity(server, config);
    expect(account).toBeTruthy();
    const response = await consultRepair(server, { ...opts, account: account!, root, authorHandlers: {},
      task: diagnosticTask(diagnosis)!, verifyDraft: async () => {}, effort: "xhigh", tier: "fast" });
    expect(response.submitted).toBe(true);
    expect(readAdvice(response.finalText, diagnosis)).toContain("asset-missing may explain state-stalled");
    const during = intercepted.mock.calls;
    expect(during.filter(([method]) => method === "turn/start")).toHaveLength(1);
    expect(during.find(([method]) => method === "turn/start")?.[1]).toMatchObject({
      model, effort: "xhigh", serviceTier: "fast", environments: [], runtimeWorkspaceRoots: [] });
    expect(during.at(-1)?.[0]).toBe("thread/unsubscribe");
    const configParams = during.find(([method]) => method === "thread/start")![1]!.config as Record<string, unknown>;
    const settings = configParams["skills.config"] as { path: string; enabled: boolean }[];
    expect(settings.length).toBeGreaterThan(0);
    expect(settings.every(s => s.enabled === false)).toBe(true);
    const render = (...args: string[]) => execFileSync(wrapper.command,
      [...wrapper.args, "debug", "prompt-input", ...args, "offline"], { cwd, encoding: "utf8", env });
    const key = "skills.config=[" + settings.map(s => "{path=" + JSON.stringify(s.path) + ",enabled=false}").join(",") + "]";
    const before = render();
    const after = render("-c", key);
    const entries = settings.map(s => path.basename(path.dirname(s.path)) + "/SKILL.md");
    expect(entries.some(entry => before.includes(entry))).toBe(true);
    expect(entries.some(entry => after.includes(entry))).toBe(false);
    intercepted.mockRestore();
    handlers.mockRestore();
    await writeFile(path.join(home, "AGENTS.md"), "SYNTHETIC_PERSONAL_INSTRUCTIONS");
    await expect(probeDiagnosticThread(server, root, model)).rejects.toThrow(/isolation/);
    await rm(path.join(home, "AGENTS.md"));
    const personal = path.join(home, "skills", "personal");
    await mkdir(personal, { recursive: true });
    await writeFile(path.join(personal, "SKILL.md"), "---\nname: personal\ndescription: synthetic canary\n---\nprivate");
    await expect(probeDiagnosticThread(server, root, model)).rejects.toThrow(/isolation/);
  } finally {
    await server?.stop();
    await rm(root, { recursive: true, force: true });
  }
});
