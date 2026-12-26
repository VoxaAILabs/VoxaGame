import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AuthorDraft, LocalCasStore, type LocalLedger, type AuthorWrite } from "@pressmake/core";
import { afterEach, expect, it, vi } from "vitest";
import type { CodingRunRequest } from "@pressmake/protocol";
import { CodexCodingSession } from "./codex-session.js";
import { CodexServerPool } from "./codex-server-pool.js";

const roots: string[] = [];
const pool = new CodexServerPool();
afterEach(async () => {
  await pool.disposeAll();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// The fixture records RPC order and checks the actual grants. It never invokes a model.
const script = String.raw`
import { appendFileSync, existsSync, readFileSync, writeSync, writeFileSync, linkSync, symlinkSync } from "node:fs";
import { createInterface } from "node:readline";
const reply = data => process.stdout.write(JSON.stringify(data) + "\n");
import { startup, probe } from ${JSON.stringify(new URL("../../test-fixtures/codex-policy.mjs", import.meta.url).href)};
let cwd, developerInstructions;
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const mode = readFileSync(process.env.MODE, "utf8");
  appendFileSync(process.env.LOG, JSON.stringify({ method, pid: process.pid, tmp: process.env.TMPDIR }) + "\n");
  const respond = result => reply({ id, result });
  if (method === "initialize" && mode.startsWith("legacy")) {
    for (const name of ["agents.enabled", "features.multi_agent_v2"]) {
      if (!process.argv.includes(name + "=false")) continue;
      writeSync(2, "unknown configuration field '" + name + "' for -c/--config");
      process.exit(2);
    }
  }
  if (method === "config/read") {
    if (mode === "legacy-enabled") return respond({ config: { ...startup, agents: { enabled: true } } });
    if (mode === "ignored") return respond({ config: { ...startup, permissions: {} } });
    return respond({ config: startup });
  }
  if (method === "command/exec") {
    cwd = params.cwd;
    if (!probe(params) || !/pwd -P|if not exist/.test(params.command.join(" "))) return respond({ exitCode: 5 });
    if (mode === "shell-exit" && developerInstructions) return respond({ exitCode: 134, stderr: "aborted token=probe-key" });
    if (mode === "bad-probe") return reply({ id, error: { message: "probe failed token=hidden-fixture" } });
    if (mode === "crash-probe" && developerInstructions) process.exit(134);
    return respond({ exitCode: 0, stdout: "pm-ok" });
  }
  if (method === "thread/start") {
    if (params.config["features.multi_agent"] !== false) process.exit(3);
    for (const name of ["agents.enabled", "features.multi_agent_v2"]) {
      if (mode.startsWith("legacy") ? name in params.config : params.config[name] !== false) process.exit(4);
    }
    developerInstructions = params.developerInstructions;
    const grant = params.config.permissions[params.permissions];
    if (params.ephemeral) {
      if (grant.network.enabled || grant.filesystem[":root"] !== "none" || params.dynamicTools.length) process.exit(5);
      return respond({ thread: { id: "thread", cwd: params.cwd }, activePermissionProfile: { id: params.permissions },
        sandbox: { type: "readOnly", networkAccess: false } });
    }
    if (cwd !== params.cwd || grant.network.enabled ||
        grant.filesystem[cwd] !== "write" || grant.filesystem[process.env.TMPDIR] !== "write") process.exit(5);
    return respond({ thread: { id: "thread", cwd: mode === "wrong-cwd" ? "/wrong" : cwd },
      approvalPolicy: mode === "wrong-approval" ? "on-request" : params.approvalPolicy,
      activePermissionProfile: { id: params.permissions },
      sandbox: { type: "workspaceWrite", writableRoots: [cwd, process.env.TMPDIR],
        networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } });
  }
  if (method === "turn/start") {
    respond({ turn: { id: "turn" } });
    if (mode === "command-failure") {
      reply({ method: "item/completed", params: { threadId: "thread", turnId: "turn",
        item: { type: "commandExecution", id: "cmd", exitCode: 134, command: "ignored", status: "failed" } } });
    }
    if (mode === "crash-turn") {
      writeSync(2, "app aborted Authorization: Bearer secret-value " + cwd);
      process.exit(134);
    }
    const notify = (method, detail) => reply({ method, params: { threadId: "thread", turnId: "turn", ...detail } });
    if (mode === "draft") {
      const item = { id: "first", type: "commandExecution" };
      notify("item/started", { item });
      for(let i=0;i<6;i++) writeFileSync(cwd + "/part" + i + ".ts", "part " + i);
      const finish = setInterval(() => {
        if (!existsSync(process.env.MODE + ".finish")) return;
        clearInterval(finish);
        notify("item/completed", { item: { ...item, status:"completed", exitCode:0 } });
        const tick = setInterval(() => {
          const next = readFileSync(process.env.MODE,"utf8");
          if (next === "draft") return;
          clearInterval(tick);
          const second = { id: "more", type: "fileChange" };
          notify("item/started", { item: second });
          writeFileSync(cwd + "/part0.ts","incomplete");
          if (next === "writing") return;
          if (next === "declined" || next === "interrupted") {
            return notify("item/completed", { item: { ...second, status: next } });
          }
          if (next === "mixed") {
            const read = { id: "read", type: "commandExecution" };
            notify("item/started", { item: read });
            notify("item/completed", { item: { ...second, status: "failed" } });
            return notify("item/completed", { item: { ...read, status: "completed", exitCode: 0 } });
          }
          if (next === "alias") symlinkSync(process.env.LOG,cwd+"/bad.ts");
          if (next === "linked") linkSync(process.env.LOG,cwd+"/bad.ts");
          notify("item/completed", { item: { ...second, status: "completed" } });
        }, 20);
      }, 20);
      return;
    }
    if (mode === "lifecycle") {
      notify("error", { willRetry: true, error: { message: "stream disconnected" } });
      for (const type of ["contextCompaction", "enteredReviewMode", "exitedReviewMode", "reasoning", "progress"]) {
        notify("item/started", { item: { type, id: type } });
        notify("item/completed", { item: { type, id: type } });
      }
      notify("item/reasoning/summaryTextDelta", { delta: "still thinking" });
      const item = { type: "agentMessage", id: "progress", phase: "commentary", text: "Drafting..." };
      notify("item/started", { item });
      notify("item/agentMessage/delta", { itemId: item.id, delta: item.text });
      notify("item/completed", { item });
    }
    if (mode === "stream") {
      notify("error", { willRetry: false, error: { message: "stream disconnected before completion",
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } } });
      return notify("turn/completed", { turn: { id: "turn", status: "failed" } });
    }
    if (mode === "child") return notify("thread/started", {
      threadId: "other", thread: { id: "other", parentThreadId: "thread" },
    });
    if (mode === "turn-only-tool") return notify("turn/completed", {
      turn: { id: "turn", status: "completed", items: [{ type: "dynamicToolCall" }] },
    });
    if (mode === "approval") return reply({ id: 900, method: "item/commandExecution/requestApproval", params: {} });
    if (mode.startsWith("tool:")) {
      return notify(mode.endsWith("fileChange") ? "item/completed" : "item/started",
        { item: { type: mode.slice(5), id: "danger" } });
    }
    const delta = JSON.stringify({ developerInstructions, input: params.input, effort: params.effort });
    reply({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", delta } });
    reply({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
    return;
  }
  if (id !== undefined) respond({});
});
`;

async function fixture() {
  const root = await mkdtemp(path.join(os.homedir(), "pm-lease-"));
  roots.push(root);
  const workspaceDir = path.join(root, "work");
  const file = path.join(root, "server.mjs");
  const MODE = path.join(root, "mode");
  const LOG = path.join(root, "log");
  await mkdir(workspaceDir);
  const projectDir = path.join(root, "project");
  await mkdir(projectDir);
  await writeFile(file, script);
  const prompt = "  " + "选择与反馈\n".repeat(2000) + " End  ";
  const request: CodingRunRequest = {
    mode: "execute", attemptId: "test-attempt", workspaceDir, effortMode: "fast",
    stageRouting: { stage: "bootstrap-playable", depthMode: "auto-refine" },
    systemPrompt: "Creative contract", userPrompt: prompt,
    command: { kind: "create", commandId: "cmd", projectId: "p", prompt, expectedRevision: 0,
      expectedCasVersion: 0, workerEpoch: 1, createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z" },
  };
  return {
    prompt, root, file, request, MODE, LOG,
    log: async () => (await readFile(LOG, "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as { pid: number; method: string; tmp: string }),
    run: async (mode: string, isolatedText = false) => {
      await writeFile(MODE, mode);
      const session = new CodexCodingSession({
        isolatedText, serverPool: pool, projectDir, sandboxBaseDir: path.join(root, "isolated"),
        spawnSpec: { command: process.execPath, args: [file] }, reasoningEffort: "xhigh", toolSurface: "unified",
        env: { HOME: root, CODEX_HOME: root, LOG, MODE },
      });
      const result = await session.run(isolatedText ? { ...request, mode: "text" } : request, undefined, undefined, { runId: "test-run" });
      return { ...result, telemetry: session.getLastRunTelemetry() };
    },
  };
}

it("never replays an interrupted turn and probes a fresh private instance on the next request", async () => {
  const { run, log, prompt } = await fixture();
  const failure = await run("crash-turn");
  expect(failure.disposition).toBe("failed");
  expect(failure.telemetry.processExits).toMatchObject([{
    runId: "test-run", stage: "bootstrap-playable", lastRpc: "turn/start", exitCode: 134,
    role: "codex-app-server", pooled: true, quarantined: true, cwd: "ready", privateTmp: "ready",
  }]);
  expect(failure.errorMessage).toContain("app aborted");
  expect(failure.errorMessage).not.toMatch(/secret-value|pm-lease/);
  expect(pool.getStats()).toMatchObject({ warmCount: 0, activeCount: 0 });
  expect((await log()).filter(e => e.method === "turn/start")).toHaveLength(1);
  const recovered = await run("healthy");
  expect(recovered.settled, recovered.errorMessage).toBe(true);
  const payload = JSON.parse(recovered.finalText);
  expect(payload.input[0].text).toBe(prompt);
  expect(payload.effort).toBe("xhigh");
  expect(payload.developerInstructions.split("yield_time_ms")).toHaveLength(2);
  const events = await log();
  const probes = events.filter(e => e.method === "command/exec");
  expect(probes).toHaveLength(2);
  expect(probes[0]!.pid).not.toBe(probes[1]!.pid);
  expect(probes[0]!.tmp).not.toBe(probes[1]!.tmp);
  expect(events.indexOf(probes[1]!)).toBeLessThan(events.findLastIndex(e => e.method === "thread/start"));
});

it("rebuilds a failed warm probe without poisoning the replacement turn promise", async () => {
  const { run, log } = await fixture();
  expect((await run("healthy")).settled).toBe(true);
  const replacement = await run("crash-probe");
  expect(replacement.settled, replacement.errorMessage).toBe(true);
  expect(replacement.telemetry.warmServerReused).toBe(false);
  expect(replacement.telemetry.processExits).toMatchObject([{ lastRpc: "command/exec", exitCode: 134 }]);
  expect(replacement.telemetry.probeFailures).toHaveLength(1);
  expect((await log()).filter(e => e.method === "turn/start")).toHaveLength(2);
});

it("fails closed with both sanitized reasons if the isolated replacement also fails preflight", async () => {
  const { run, log } = await fixture();
  const failed = await run("bad-probe");
  expect(failed.disposition).toBe("failed");
  expect(failed.errorMessage).not.toContain("hidden-fixture");
  expect(failed.telemetry.probeFailures).toHaveLength(2);
  expect(failed.telemetry.probeFailures.join()).not.toContain("hidden-fixture");
  expect((await log()).some(e => e.method === "turn/start")).toBe(false);
  expect(pool.getStats()).toMatchObject({ warmCount: 0, activeCount: 0 });
});

it("distinguishes a probe command exit from an app-server crash", async () => {
  const { run } = await fixture();
  expect((await run("healthy")).settled).toBe(true);
  const replacement = await run("shell-exit");
  expect(replacement.settled, replacement.errorMessage).toBe(true);
  expect(replacement.telemetry.processExits).toMatchObject([{
    role: "codex-probe-shell", pid: null, exitCode: 134, signal: null, lastRpc: "command/exec",
  }]);
  expect(replacement.telemetry.probeFailures[0]).toContain("aborted");
  expect(JSON.stringify(replacement.telemetry)).not.toContain("probe-key");
});

it("allows isolated lifecycle events, reasoning and successful reconnects without reducing effort", async () => {
  const { run } = await fixture();
  const result = await run("lifecycle", true);
  expect(result.settled, result.errorMessage).toBe(true);
  expect(JSON.parse(result.finalText).effort).toBe("xhigh");
});

it.each(["tool:commandExecution", "tool:fileChange", "tool:webSearch", "tool:imageGeneration",
  "tool:dynamicToolCall", "tool:mcpToolCall", "turn-only-tool", "approval"])("fails isolated %s explicitly without reporting user cancellation", async mode => {
  const { run } = await fixture();
  expect(await run(mode, true)).toMatchObject({ disposition: "failed", cancelled: false, errorMessage: "forbidden_tool_item" });
});

it.each(["tool:collabAgentToolCall", "tool:subAgentActivity", "child"])("quarantines unexpected delegation %s", async mode => {
  const { run } = await fixture();
  for (const isolated of [false, true]) {
    expect(await run(mode, isolated)).toMatchObject({ disposition: "failed", cancelled: false, errorMessage: "forbidden_tool_item" });
    expect(pool.getStats()).toMatchObject({ warmCount: 0, activeCount: 0 });
  }
});

it("keeps terminal stream and process evidence for isolated callers", async () => {
  const { run } = await fixture();
  expect(await run("stream", true)).toMatchObject({ disposition: "failed",
    errorMessage: expect.stringMatching(/stream disconnected.*HTTP 502/) });
  expect(await run("crash-turn", true)).toMatchObject({ disposition: "failed",
    telemetry: { processExits: [{ role: "codex-app-server", exitCode: 134, signal: null }] } });
});

it("fails closed before any command or turn on a missing named profile", async () => {
  const { run, log } = await fixture();
  const result = await run("ignored");
  expect(result.disposition).toBe("failed");
  expect(result.errorMessage).toContain("permission profile");
  expect((await log()).some(e => ["command/exec", "thread/start", "turn/start"].includes(e.method))).toBe(false);
  expect(pool.getStats().warmCount).toBe(0);
});

it("records the first model command failure separately from server health", async () => {
  const { run } = await fixture();
  const result = await run("command-failure");
  expect(result.settled, result.errorMessage).toBe(true);
  expect(result.telemetry).toMatchObject({ firstCommandFailure: 134, processExits: [], probeFailures: [] });
  expect((await run("healthy")).telemetry.warmServerReused).toBe(true);
});

it.each(["wrong-cwd", "wrong-approval"])("refuses a %s thread even after successful preflight", async mode => {
  const { run, log } = await fixture();
  const result = await run(mode);
  expect(result.disposition).toBe("failed");
  expect(result.errorMessage).toContain("workspace or approval policy");
  const methods = (await log()).map(event => event.method);
  expect(methods).toContain("command/exec");
  expect(methods).not.toContain("turn/start");
  expect(pool.getStats().warmCount).toBe(0);
});


it.each(["legacy", "current", "legacy-enabled"])("negotiates %s flags before any ordinary tool or turn", async mode => {
  const { run, log } = await fixture();
  const result = await run(mode);
  const events = await log();
  const permitted = mode !== "legacy-enabled";
  expect(result.settled, result.errorMessage).toBe(permitted);
  expect(events.filter(e => e.method === "initialize")).toHaveLength(mode === "current" ? 1 : 3);
  expect(events.filter(e => e.method === "command/exec")).toHaveLength(1);
  expect(events.filter(e => e.method === "turn/start")).toHaveLength(permitted ? 1 : 0);
});

it.each(["writing", "declined", "interrupted", "mixed", ...(process.platform === "win32" ? [] : ["alias", "linked"])])(
  "seals isolated-copy batches before a host callback and retains them across %s", async next => {
    const { root, file, request, MODE, LOG } = await fixture();
    const project = path.join(root, "project");
    const run = path.join(root, "run-" + process.pid + "-" + randomUUID());
    const workspaceDir = path.join(run, "work");
    const privateTmpDir = path.join(run, "tmp");
    await mkdir(run, { mode: 0o700 });
    await mkdir(workspaceDir);
    await mkdir(privateTmpDir, { mode: 0o700 });
    await writeFile(MODE, "draft");
    const store = new LocalCasStore(project);
    await store.init();
    const baseline = await store.computeSourceDigest(workspaceDir);
    const recordPrivateDraft = vi.fn();
    const draft = new AuthorDraft({ assertAuthor() {}, recordPrivateDraft } as unknown as LocalLedger,
      store, { lease: { attemptId: request.attemptId } } as AuthorWrite, workspaceDir, baseline, baseline);
    const session = new CodexCodingSession({
      projectDir: workspaceDir, sandboxBaseDir: path.join(root, "private"),
      spawnSpec: { command: process.execPath, args: [file] },
      env: { HOME: root, CODEX_HOME: root, LOG, MODE },
    });
    const controller = new AbortController();
    const started = new Set<string>();
    const job = session.run({ ...request, workspaceDir, privateTmpDir, signal: controller.signal }, event => {
      if (event.type === "tool_started") started.add(event.callId);
      draft.observe(event);
    });
    try {
      await vi.waitFor(() => expect(started.has("first")).toBe(true), { timeout: 4000 });
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(recordPrivateDraft).not.toHaveBeenCalled();
      await writeFile(MODE + ".finish", "");
      await vi.waitFor(() => expect(recordPrivateDraft).toHaveBeenCalledTimes(1), { timeout: 4000 });
      const rev = recordPrivateDraft.mock.calls[0]![2];
      expect((await store.verifySealedSource(rev)).files).toHaveLength(6);
      // The fixture polls this file. A truncate/write gap would be read as
      // an empty mode and fall through to the successful tool branch.
      await writeFile(MODE + ".next", next);
      await rename(MODE + ".next", MODE);
      await vi.waitFor(() => expect(started.has("more")).toBe(true), { timeout: 4000 });
      await new Promise(resolve => setTimeout(resolve, 950));
      expect(recordPrivateDraft).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      await job;
      await draft.close();
    }
    expect(await readFile(path.join(workspaceDir, "part0.ts"), "utf8")).toBe("part 0");
  },
);
