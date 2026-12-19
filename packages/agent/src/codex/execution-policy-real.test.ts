import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import type { CodingRunRequest } from "@pressmake/protocol";
import { CodexAppServer } from "./app-server.js";
import { CodexCodingSession } from "./codex-session.js";
import { CodexServerPool } from "./codex-server-pool.js";
import { discoverPrivateRuntime, resolveCodexBinary } from "./discovery.js";
import { buildExecutionPolicy, resolveCodexDenials, type ExecutionPolicy } from "./execution-policy.js";

// A missing native directory must fail safely, even if shared TMPDIR is writable.
const unavailable = vi.hoisted(() => ({ privateRoots: false }));
vi.mock("@pressmake/core", async original => {
  const core = await original<typeof import("@pressmake/core")>();
  return { ...core,
    darwinUserTempDir: (only?: boolean) => unavailable.privateRoots ? undefined : core.darwinUserTempDir(only),
    resolveHealthyTempDir: (...args: Parameters<typeof core.resolveHealthyTempDir>) =>
      unavailable.privateRoots && args[1]?.preferPrivate ? "/private/tmp" : core.resolveHealthyTempDir(...args),
  };
});

// Real CLI and OS sandbox, with no user config, credentials or paid model.
const cliPath = ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"].find(existsSync);
describe.skipIf(process.platform !== "darwin" || !cliPath)("Codex Seatbelt", () => {
  let root: string, outsideRoot: string, cwd: string, temp: string, home: string, binary: string;
  let env: Record<string, string>;
  let policy: ExecutionPolicy;
  const pool = new CodexServerPool();
  const servers: CodexAppServer[] = [];
  const checkCanaryCleanup = (params: Record<string, unknown> | undefined) => {
    const { PM_CANARY } = params?.env as { PM_CANARY: string };
    expect(PM_CANARY).not.toMatch(/^\/(?:private\/)?tmp\//);
    expect(existsSync(path.dirname(PM_CANARY))).toBe(false);
  };
  const start = async (startup: ExecutionPolicy) => {
    const server = new CodexAppServer(binary, cwd, env, {}, undefined, startup);
    servers.push(server);
    await server.initialize();
    return server;
  };

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pm-real-")));
    // Keep the lease under the caller's TMPDIR, even when :minimal can read
    // that tree. Place unrelated files and the prior candidate outside it.
    const userTemp = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
    outsideRoot = await realpath(await mkdtemp(path.join(userTemp, "pm-outside-")));
    const run = path.join(root, "run-" + process.pid + "-" + randomUUID());
    cwd = path.join(run, "work");
    temp = path.join(run, "tmp");
    home = path.join(root, "codex");
    for (const dir of [run, cwd, temp, home, path.join(cwd, ".pressmake"), path.join(root, ".codex")]) {
      await mkdir(dir, { mode: 0o700 });
    }
    const prefix = path.join(root, ".nvm/versions/node/v22.0.0");
    const typescript = path.join(prefix, "lib/node_modules/typescript");
    await mkdir(path.join(prefix, "bin"), { recursive: true });
    await cp(path.dirname(createRequire(import.meta.url).resolve("typescript/package.json")), typescript, { recursive: true });
    await symlink(path.join(typescript, "bin/tsc"), path.join(prefix, "bin/tsc"));
    env = { HOME: root, CODEX_HOME: home, PATH: path.join(prefix, "bin") + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      TMPDIR: temp, TEMP: temp, TMP: temp, SHELL: "/bin/zsh" };
    const cli = await resolveCodexBinary({ env, overridePath: cliPath! });
    expect(cli?.version).toBe("0.178.0");
    binary = cli!.realPath;
    const runtime = await discoverPrivateRuntime(env, cwd);
    expect(runtime.tools.node).toBeTruthy();
    expect(runtime.tools.tsc).toBe(path.join(typescript, "bin/tsc"));
    policy = buildExecutionPolicy({
      platform: process.platform, mode: "execute", blind: false, refinement: true, cwd, temp, runtime, networkAllowed: true,
      denies: await resolveCodexDenials(env, [path.join(cwd, ".pressmake")], true),
    });
  });

  afterEach(async () => {
    unavailable.privateRoots = false;
    vi.restoreAllMocks();
    await pool.disposeAll();
    await Promise.all(servers.splice(0).map(server => server.stop()));
    await rm(root, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  });

  it("runs zsh, native utilities and Node while denying siblings, metadata, memory, aliases, writes and network", async () => {
    const server = await start(policy);
    await server.probeExecutionLease(policy, new AbortController().signal);
    const secret = "private-sentinel";
    const outside = path.join(outsideRoot, "sibling");
    const link = path.join(cwd, "alias");
    const files = [outside, path.join(cwd, ".pressmake/ledger.sqlite"), path.join(home, "memories_1.sqlite-wal"),
      path.join(root, ".codex/memories_v2_1.sqlite-shm")];
    for (const file of files) await writeFile(file, secret);
    await symlink(outside, link);
    await writeFile(path.join(cwd, "allowed"), "inside");
    const exec = (command: string[]) => server.request<{ exitCode: number; stdout: string }>(
      "command/exec", { cwd, command, permissionProfile: policy.profile });
    const result = await exec(["/bin/zsh", "-fc", '/bin/cat allowed && "$1" --version', "--", policy.tools.node!]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^insidev\d+/);
    for (const file of [...files, link]) {
      expect(await exec(["/bin/cat", file])).toMatchObject({ exitCode: 1, stdout: "" });
    }
    const node = policy.tools.node!;
    expect((await exec([node, "-e", "require('fs').writeFileSync(process.argv[1], 'bad')", outside])).exitCode).not.toBe(0);
    expect(await readFile(outside, "utf8")).toBe(secret);
    expect(await exec([node, "-e", "require('fs').writeFileSync(process.argv[1], 'ok')", path.join(temp, "ok")])).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    const listener = createServer().listen(0, "127.0.0.1");
    try {
      await new Promise(resolve => listener.once("listening", resolve));
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("Missing listener");
      const proof = await exec([node, "-e", "require('net').connect(" + address.port +
        ", '127.0.0.1').on('connect', () => process.exit(9)).on('error', e => console.log(e.code))"]);
      expect(proof.stdout.trim()).toMatch(/^(EPERM|EACCES)$/);
    } finally {
      listener.close();
    }
  });

  it("reports no author dispatch when only shared directories remain", async () => {
    const shared = await mkdtemp("/private/tmp/pm-shared-");
    const run = path.join(shared, "run-" + process.pid + "-" + randomUUID());
    const workspaceDir = path.join(run, "work");
    const privateTmpDir = path.join(run, "tmp");
    try {
      for (const dir of [run, workspaceDir, privateTmpDir]) await mkdir(dir, { mode: 0o700 });
      unavailable.privateRoots = true;
      const rpc = vi.spyOn(CodexAppServer.prototype, "request");
      const result = await new CodexCodingSession({ binaryPath: binary, env, sandboxBaseDir: shared,
        projectDir: root, serverPool: pool }).run({
        mode: "execute", workspaceDir, privateTmpDir, attemptId: "blocked",
        stageRouting: { stage: "targeted-refinement", isolatedRefinement: true },
        systemPrompt: "fixture", userPrompt: "fixture",
        command: { projectId: "fixture", kind: "edit", commandId: "test", prompt: "fixture",
          expectedRevision: 1, expectedCasVersion: 1, workerEpoch: 1, createdAt: new Date().toISOString(),
          expiresAt: "2099-01-01T00:00:00.000Z" },
      });
      expect(result, result.errorMessage).toMatchObject({ settled: false, inputTokens: 0, outputTokens: 0,
        refinementBlocker: "codex_isolation_unavailable" });
      expect(rpc.mock.calls.map(([method]) => method)).toEqual(["initialize", "config/read"]);
    } finally { await rm(shared, { recursive: true, force: true }); }
  });

  it("detects a broad fallback even when the shell and tooling work", async () => {
    const grants = { ...policy.grants, filesystem: { ...policy.grants.filesystem, ":root": "read" as const } };
    const broad = { ...policy, grants, permissions: { [policy.profile]: grants } };
    const server = await start(broad);
    const requests = vi.spyOn(server, "request");
    await expect(server.probeExecutionLease(broad, new AbortController().signal))
      .rejects.toMatchObject({ code: "CODEX_INCOMPATIBLE", message: expect.stringContaining("exit 1") });
    checkCanaryCleanup(requests.mock.calls.find(([method]) => method === "command/exec")?.[1]);
  });

  it("rejects missing runtime grants before any turn even where legacy workspaceWrite passes", async () => {
    const { [":minimal"]: _removed, ...filesystem } = policy.grants.filesystem;
    const grants = { ...policy.grants, filesystem };
    const broken = { ...policy, grants, permissions: { [policy.profile]: grants } };
    const server = await start(broken);
    const legacy = await server.request("command/exec", {
      cwd, command: ["/bin/zsh", "-fc", "/bin/ls -d ."],
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [cwd, temp],
        networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true },
    });
    expect(legacy).toMatchObject({ exitCode: 0 });
    const requests = vi.spyOn(server, "request");
    const error = await server.probeExecutionLease(broken, new AbortController().signal).catch(err => err);
    expect(error).toMatchObject({ code: "CODEX_INCOMPATIBLE" });
    expect(error.message).not.toContain(root);
    expect(requests.mock.calls.map(call => call[0])).toEqual(["config/read", "command/exec"]);
  });

  it("checks real standalone and pooled threads, changed grants, fork and repair against a loopback model", async () => {
    const prior = path.join(outsideRoot, "run-" + process.pid + "-" + randomUUID());
    const workspaceDir = path.join(prior, "work");
    const privateTmpDir = path.join(prior, "tmp");
    for (const dir of [prior, workspaceDir, privateTmpDir]) await mkdir(dir, { mode: 0o700 });
    const bodies: string[] = [];
    const provider = createServer(async (req, res) => {
      if (!req.url?.endsWith("/responses")) { res.writeHead(404).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      bodies.push(Buffer.concat(chunks).toString());
      const hidden = bodies.length > 4 ? path.join(workspaceDir, "previous") : path.join(outsideRoot, "outside");
      const command = "node -p 'process.version' && tsc --version && pwd -P && ! /bin/cat " + "'" + hidden.replaceAll("'", "'\\''") + "'";
      const id = "resp_" + bodies.length;
      const item = bodies.length % 2 === 1 ? {
        type: "custom_tool_call", namespace: "functions", name: "exec", call_id: "call_" + bodies.length,
        id: "ctc_" + bodies.length, status: "completed",
        input: "text(await tools.exec_command(" + JSON.stringify({ cmd: command }) + "))",
      } : { type: "message", id: "msg_" + bodies.length, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Done." }] };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const data of [
        { type: "response.created", response: { id, status: "in_progress" } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, status: "completed", output: [item] } },
      ]) res.write("event: " + data.type + "\ndata: " + JSON.stringify(data) + "\n\n");
      res.end();
    }).listen(0, "127.0.0.1");
    try {
      await new Promise(resolve => provider.once("listening", resolve));
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("Missing provider");
      await writeFile(path.join(home, "config.toml"), [
        'model_provider = "fixture"', 'check_for_update_on_startup = false', '[model_providers.fixture]',
        'name = "Fixture"', 'wire_api = "responses"', 'base_url = "http://127.0.0.1:' + address.port + '/v1"',
      ].join("\n"));
      await writeFile(path.join(home, "AGENTS.md"), "GLOBAL_DEFAULT_SENTINEL");
      await writeFile(path.join(home, "AGENTS.override.md"), "GLOBAL_OVERRIDE_SENTINEL");
      await writeFile(path.join(workspaceDir, "AGENTS.md"), "PROJECT_DOC_SENTINEL");
      const options = { env, binaryPath: binary, projectDir: root, sandboxBaseDir: path.join(root, "sandbox"),
        reasoningEffort: "xhigh", modelId: "gpt-6.3-astra" };
      const request: CodingRunRequest = {
        attemptId: "author", workspaceDir, privateTmpDir, mode: "execute", baseRevision: 1, nextRevision: 2,
        stageRouting: { stage: "targeted-refinement", isolatedRefinement: true },
        skills: [{ slug: "fixture-skill", description: "SKILL_SENTINEL", body: "Fixture", disableModelInvocation: false }],
        command: { kind: "edit", projectId: "fixture", commandId: "fixture", expectedRevision: 1, workerEpoch: 1,
          expectedCasVersion: 1, prompt: "Local test", createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00Z" },
        systemPrompt: "DEVELOPER_SENTINEL", userPrompt: "Local test",
      };
      // The loopback model has no login. Supply only an account identity.
      // Permissions, server reuse, thread/fork and command execution stay real.
      const requestRpc = CodexAppServer.prototype.request;
      const rpcs = vi.spyOn(CodexAppServer.prototype, "request").mockImplementation(function (
        this: CodexAppServer, method, params, timeout,
      ) {
        if (method === "account/read") return Promise.resolve({ userId: "local-fixture", account: { type: "chatgpt" } });
        return requestRpc.call(this, method, params, timeout);
      });
      await writeFile(path.join(workspaceDir, "previous"), "OUTSIDE_SENTINEL");
      await writeFile(path.join(outsideRoot, "outside"), "OUTSIDE_SENTINEL");
      const standalone = await new CodexCodingSession(options).run(request);
      expect(standalone.settled, standalone.errorMessage).toBe(true);
      await rm(path.join(home, "AGENTS.override.md"));
      const session = new CodexCodingSession({ ...options, serverPool: pool });
      const cold = await session.run(request);
      expect(cold.settled, cold.errorMessage).toBe(true);
      await writeFile(path.join(cwd, "AGENTS.md"), "PROJECT_DOC_SENTINEL");
      const revised = { ...request, workspaceDir: cwd, privateTmpDir: temp, attemptId: "revise", baseRevision: 2, nextRevision: 3 };
      const warm = await session.run(revised);
      expect(warm.settled, warm.errorMessage).toBe(true);
      const author = session.getLastRunTelemetry();
      expect(author).toMatchObject({ warmServerReused: true, forkRequested: false, threadForked: false });
      expect(rpcs.mock.calls.some(([method]) => method === "thread/fork")).toBe(false);
      expect(author.repairIdentity).toBeTruthy();
      expect(author.repairProvider).toBe("fixture");
      if (warm.snapshot.adapterKind !== "codex-cli" || !warm.snapshot.cliSessionId) throw new Error("Missing author thread");
      const store = new LocalCasStore(root);
      const digest = await store.computeSourceDigest(cwd);
      const verifyDraft = vi.fn(async () => { await store.verifyWorkspaceMatchesSourceRev(cwd, digest); });
      const sameDraft = new CodexCodingSession({ ...options, serverPool: pool, initialSnapshot: warm.snapshot,
        privateRepair: { identity: author.repairIdentity!, provider: author.repairProvider!, lifetime: new AbortController().signal,
          handoff: "", verifyDraft } });
      const repair = await sameDraft.run({ ...revised, repairFeedback: { stage: "playtest", round: 1, summary: "fix", details: [] } });
      expect(repair.settled, repair.errorMessage).toBe(true);
      expect(sameDraft.getLastRunTelemetry()).toMatchObject({ warmServerReused: true, forkRequested: true, threadForked: true });
      expect(verifyDraft).toHaveBeenCalled();
      expect(rpcs.mock.calls.filter(([method]) => method === "thread/fork").map(([, args]) => args?.threadId))
        .toEqual([warm.snapshot.cliSessionId]);
      const calls = rpcs.mock.calls;
      const probes = calls.filter(([method]) => method === "command/exec");
      expect(probes).toHaveLength(4);
      for (const [, params] of probes) checkCanaryCleanup(params);
      expect(calls.filter(([method]) => method === "turn/start")).toHaveLength(4);
      expect(bodies).toHaveLength(8);
      for (const [index, body] of bodies.entries()) {
        if (index % 2 === 1) {
          const output = JSON.parse(JSON.parse(body).input.at(-1).output.at(-1).text);
          expect(output.exit_code, output.output).toBe(0);
          expect(output.output).toMatch(/^v\d+\./);
          expect(output.output).toContain("Version ");
          expect(output.output).toContain(index < 4 ? workspaceDir : cwd);
          expect(output.output).toContain("Operation not permitted");
          expect(output.output).not.toContain("OUTSIDE_SENTINEL");
        }
        expect(body).not.toContain("PROJECT_DOC_SENTINEL");
        expect(body).toContain("DEVELOPER_SENTINEL");
        expect(body.includes("fixture-skill/SKILL.md")).toBe(true);
        expect(body.includes("Staged skill directory for this turn")).toBe(true);
        // Explicit remaining CLI boundary. The global provider is independent of project discovery.
        expect(body.includes("GLOBAL_OVERRIDE_SENTINEL")).toBe(index < 2);
        expect(body.includes("GLOBAL_DEFAULT_SENTINEL")).toBe(index >= 2);
        expect(JSON.parse(body)).toMatchObject({ model: "gpt-6.3-astra", reasoning: { effort: "xhigh" } });
      }
    } finally {
      provider.close();
    }
  });
});
