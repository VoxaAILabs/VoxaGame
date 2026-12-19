import { darwinUserTempDir } from "@pressmake/core";
import { settleProcessGroup } from "../settle-process-group.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MAX_VISUAL_REVIEW_BYTES, MAX_VISUAL_REVIEW_FRAMES, scrubMediaProviderText, type CodexDiscoveryStatus, type CodexModelInfo } from "@pressmake/protocol";
import { executionPolicyArgs, matchesExecutionPolicy, shellProbe, type ExecutionPolicy } from "./execution-policy.js";
import { redactSecrets } from "../redact.js";
import {
  augmentPosixCodexPath,
  buildCodexChildEnv,
  getCodexHomeDir,
  probeCodexLoginStatus,
  resolveCodexBinary,
  resolveHealthyTempDir,
} from "./discovery.js";

const DEFAULT_RPC_TIMEOUT_MS = 45_000;
const processExitChannel = channel("voxagame.codex.process-exit");

export const CODEX_MEMORY_ISOLATION_VERSION = 2;
// Older and newer tool registries have independent switches. Neither the
// multiAgentMode prompt hint nor the feature list alone establishes isolation.
export const CODEX_NO_DELEGATION = {
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "agents.enabled": false,
} as const;

export function isCodexDelegation(method: string, params: Record<string, unknown>): boolean {
  if (method === "thread/started") {
    const thread = asRecord(params.thread);
    return Boolean(thread?.parentThreadId || asRecord(thread?.source)?.subAgent);
  }
  const childItem = (value: unknown) =>
    /^(collabagenttoolcall|subagentactivity)$/.test(String(asRecord(value)?.type).toLowerCase().replaceAll("_", ""));
  if (childItem(params.item)) return true;
  const items = asRecord(params.turn)?.items;
  return Array.isArray(items) && items.some(childItem);
}

export const CODEX_ISOLATION_CONFIG = {
  project_doc_max_bytes: 0,
  "features.memories": false,
  "memories.use_memories": false,
  "memories.generate_memories": false,
} as const;

/** Explicit app-server rejection, distinct from a lost or malformed reply. */
export class CodexRpcError extends Error {}

export class CodexCompatibilityError extends Error {
  readonly code = "CODEX_INCOMPATIBLE" as const;
  constructor(message: string) {
    super(message);
    this.name = "CodexCompatibilityError";
  }
}

type DirectoryState = "ready" | "missing" | "inaccessible" | "unsafe" | "unset";

function directoryState(dir: string | undefined, privateTemp = false): DirectoryState {
  if (!dir) return "unset";
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || realpathSync.native(dir) !== dir) return "unsafe";
    if (privateTemp && process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) return "unsafe";
    accessSync(dir, constants.R_OK | constants.X_OK | (privateTemp ? constants.W_OK : 0));
    return "ready";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "inaccessible";
  }
}

// Seatbelt's :minimal can read /private/tmp (including the /tmp alias).
// Use a private parent outside both that tree and any explicit grant or
// denial, so only the root read ceiling can account for the failed read.
export class CodexProbeLocationError extends CodexCompatibilityError {
  constructor() { super("No private location available for the Codex isolation probe."); }
}

async function createCanaryDirectory({ temp, cwd, grants }: ExecutionPolicy): Promise<string> {
  const parent = path.dirname(temp);
  const windows = process.platform === "win32";
  const roots = Object.keys(grants.filesystem).filter(path.isAbsolute);
  const eligible = (dir: string) =>
    !/^\/(?:private\/)?tmp(?:\/|$)/.test(dir) && dir !== os.homedir() &&
    !roots.some(root => dir === root || dir.startsWith(root + path.sep)) &&
    directoryState(dir, true) === "ready";
  // A healthy inherited path may still be readable under :minimal. Query
  // Darwin independently before the generic fallback, and recheck the leaf.
  const candidates = windows ? [() => parent] : [() => parent, () => path.dirname(cwd),
    () => darwinUserTempDir(true), () => realpathSync.native(resolveHealthyTempDir({}, { preferPrivate: true }))];
  for (const candidate of candidates) {
    let probe: string | undefined;
    try {
      const dir = candidate();
      if (!dir || (!windows && !eligible(dir))) continue;
      probe = await mkdtemp(path.join(dir, ".pm-probe-"));
      if (!windows && (!eligible(probe) || directoryState(dir, true) !== "ready")) throw new CodexProbeLocationError();
      await writeFile(path.join(probe, "outside"), "private", { mode: 0o600, flag: "wx" });
      return probe;
    } catch {
      if (probe) await rm(probe, { recursive: true, force: true }).catch(() => {});
    }
  }
  throw new CodexProbeLocationError();
}

export interface CodexProcessDiagnostic {
  runId: string;
  role: "codex-app-server" | "codex-probe-shell";
  stage: string;
  instanceId: string;
  pid: number | null;
  pooled: boolean;
  quarantined: true;
  lastRpc: string | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  cwd: DirectoryState;
  privateTmp: DirectoryState;
  stderrTail: string;
}

export interface CodexAppServerHandlers {
  blindReview?: boolean;
  context?: { runId: string; stage: string; cwd: string; pooled: boolean };
  onDiagnostic?: (diagnostic: CodexProcessDiagnostic) => void;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onServerRequest?: (
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  onExit?: (message: string) => void;
}

export interface CodexSpawnSpec {
  command: string;
  args: string[];
}

// CLI 0.178 loads both personal instruction filenames independently of the
// project document limit. Keep the original CLI home, login and policy layers.
// Only the dedicated review child on macOS gets an additional read denial.
// Parameter binding keeps all path text out of the Seatbelt program.
function reviewLaunch(command: string, args: string[], env: Record<string, string>): CodexSpawnSpec {
  if (process.platform !== "darwin") return { command, args };
  const home = getCodexHomeDir(env);
  const blocked = () => new Error("REVIEW_INSTRUCTIONS: Cannot verify personal instruction isolation");
  if (!path.isAbsolute(home) || (env.CODEX_HOME && env.CODEX_HOME !== home)) throw blocked();
  try {
    // Global files are refreshed at turn/start, after the thread receipt. Keep
    // both denials active for the process lifetime even when no file exists yet.
    const exists = lstatSync(home, { throwIfNoEntry: false });
    const root = exists ? realpathSync.native(home) : path.join(realpathSync.native(path.dirname(home)), path.basename(home));
    if (exists && lstatSync(root).uid !== process.getuid?.()) throw blocked();
    for (const name of ["AGENTS.md", "AGENTS.override.md"]) {
      const file = lstatSync(path.join(root, name), { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.())) throw blocked();
    }
    return {
      command: "/usr/bin/sandbox-exec",
      args: [
        "-D", "PM_USER=" + path.join(root, "AGENTS.md"),
        "-D", "PM_OVERRIDE=" + path.join(root, "AGENTS.override.md"),
        "-p", '(version 1)(allow default)(deny file-read* (literal (param "PM_USER")) (literal (param "PM_OVERRIDE")))',
        command, ...args,
      ],
    };
  } catch {
    throw blocked();
  }
}

export function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

export function requireCodexPermissionProfile(
  response: { activePermissionProfile?: { id?: string } },
  expectedProfile: string,
): void {
  if (response.activePermissionProfile?.id !== expectedProfile) {
    throw new CodexCompatibilityError(
      `Codex did not activate permission profile "${expectedProfile}" correctly. Please update Codex CLI.`,
    );
  }
}

export function requireCodexIsolatedWorkspaceSandbox(
  response: {
    activePermissionProfile?: { id?: string } | null;
    sandbox?: {
      type?: string;
      writableRoots?: unknown[];
      networkAccess?: boolean;
      excludeTmpdirEnvVar?: boolean;
      excludeSlashTmp?: boolean;
    } | null;
  },
  expectedProfile: string,
  opts?: {
    allowedWritableRoots?: readonly string[];
    requiredWritableRoots?: readonly string[];
    expectedNetworkAccess?: boolean;
  },
): void {
  requireCodexPermissionProfile(
    { ...(response.activePermissionProfile ? { activePermissionProfile: response.activePermissionProfile } : {}) },
    expectedProfile,
  );
  const sb = response.sandbox;
  if (!sb || sb.type !== "workspaceWrite") {
    throw new CodexCompatibilityError(
      "Codex did not activate workspaceWrite sandbox.",
    );
  }
  const expectedNet = opts?.expectedNetworkAccess ?? false;
  if (sb.networkAccess !== expectedNet) {
    throw new CodexCompatibilityError(
      "Codex workspace sandbox networkAccess mismatch.",
    );
  }
  if (sb.excludeTmpdirEnvVar !== true || sb.excludeSlashTmp !== true) {
    throw new CodexCompatibilityError(
      "Codex workspace sandbox did not exclude shared temporary directories (/tmp / $TMPDIR).",
    );
  }
  if (!Array.isArray(sb.writableRoots)) {
    throw new CodexCompatibilityError("Codex workspace sandbox missing writableRoots.");
  }
  const allowed = new Set((opts?.allowedWritableRoots ?? []).map((p) => path.resolve(p)));
  const reported = new Set<string>();
  for (const root of sb.writableRoots) {
    if (typeof root !== "string" || !path.isAbsolute(root) || !allowed.has(path.resolve(root))) {
      throw new CodexCompatibilityError(
        "Codex workspace sandbox exposed unexpected writableRoot.",
      );
    }
    reported.add(path.resolve(root));
  }
  for (const required of opts?.requiredWritableRoots ?? []) {
    if (!reported.has(path.resolve(required))) {
      throw new CodexCompatibilityError("Codex workspace sandbox is missing required writableRoot.");
    }
  }
}

export function requireCodexReadOnlySandbox(
  response: {
    activePermissionProfile?: { id?: string } | null;
    sandbox?: { type?: string; networkAccess?: boolean } | null;
  },
  profile: string,
): void {
  requireCodexPermissionProfile(
    { ...(response.activePermissionProfile ? { activePermissionProfile: response.activePermissionProfile } : {}) },
    profile,
  );
  if (response.sandbox?.type !== "readOnly" || response.sandbox.networkAccess !== false) {
    throw new CodexCompatibilityError("Codex did not activate a read-only sandbox with network access disabled.");
  }
}

export class CodexAppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout | undefined }
  >();
  private readonly stdoutParts: string[] = [];
  private stdoutBytes = 0;
  private readonly instanceId = randomUUID();
  private readonly privateTmp: string | undefined;
  private readonly env: Record<string, string>;
  private readonly processSecrets: string[];
  private context: NonNullable<CodexAppServerHandlers["context"]>;
  private lastRpc: string | null = null;
  private stderrTail = "";
  private exiting = false;
  private skippingLongLine = false;
  private closed = false;
  private spawnFailed = false;
  private exitDrainTimer: NodeJS.Timeout | null = null;
  private stdoutEofTimer: NodeJS.Timeout | null = null;
  private stopPromise: Promise<void> | null = null;
  private static readonly MAX_STDOUT_FRAME_BYTES = 16 * 1024 * 1024;
  // The CLI echoes inline images in user messages and optional raw events.
  // Exempt only those exact bytes, once per notification on this turn.
  private imageEcho: {
    requestId: number; threadId: string; turnId?: string; bytes: number; hashes: string[]; started: boolean; raw: boolean;
  } | undefined;

  constructor(
    private readonly binaryPath: string,
    private readonly cwd: string,
    env: Record<string, string>,
    private handlers: CodexAppServerHandlers = {},
    private readonly spawnSpec?: CodexSpawnSpec,
    private readonly startupPolicy?: ExecutionPolicy,
    readonly delegationConfig: Readonly<Partial<typeof CODEX_NO_DELEGATION>> = CODEX_NO_DELEGATION,
  ) {
    this.privateTmp = env.TMPDIR ?? env.TEMP;
    this.context = handlers.context ?? { runId: randomUUID(), stage: "standalone", cwd, pooled: false };
    this.processSecrets = Object.entries(env)
      .filter(([name]) => /token|secret|password|credential|api[_-]?key/i.test(name))
      .map(([, value]) => value);
    const cmd = spawnSpec?.command ?? binaryPath;
    // The code host is initialized at process start. A thread override alone
    // cannot prevent native tool execution in a detached visual review.
    const args = [...(spawnSpec?.args ?? ["app-server"]),
      ...(handlers.blindReview ? ["-c", "features.code_mode_host=false", "-c", "features.plugins=false",
        "-c", "features.apps=false", "-c", "features.hooks=false", "-c", "features.js_repl=false"] : []),
      ...Object.keys(delegationConfig).flatMap(key => ["-c", key + "=false"]),
      ...(startupPolicy ? executionPolicyArgs(startupPolicy) : [])];
    const spawnEnv =
      !spawnSpec && process.platform !== "win32" && binaryPath
        ? {
            ...env,
            PATH: augmentPosixCodexPath(env.PATH ?? "", {
              home: env.HOME || os.homedir(),
              extraDirs: [path.dirname(binaryPath)],
            }),
          }
        : env;
    this.env = { ...spawnEnv };
    const launch = handlers.blindReview ? reviewLaunch(cmd, args, spawnEnv) : { command: cmd, args };
    this.child = spawn(launch.command, launch.args, {
      cwd,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    this.child.stdin.on("error", (err) => {
      if (this.isClosed() || !this.child.pid) return;
      this.failAll(`Codex app-server stdin error: ${this.sanitize(err.message)}`);
      void this.stop();
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.consumeStdout(chunk);
    });
    this.child.stdout.once("end", () => {
      if (this.isClosed()) return;
      this.stdoutEofTimer = setTimeout(() => {
        this.stdoutEofTimer = null;
        if (!this.isClosed()) {
          this.flushTrailingStdout();
          this.failAll("Codex app-server protocol stdout closed unexpectedly");
        }
      }, 150);
      this.stdoutEofTimer.unref?.();
    });
    this.child.stdout.once("error", (err) => {
      if (this.closed) return;
      this.failAll(`Codex app-server stdout error: ${this.sanitize(err.message)}`);
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      // Keep complete lines so a truncated credential cannot lose its field name.
      if (this.skippingLongLine) {
        const newline = chunk.indexOf("\n");
        if (newline < 0) return;
        this.skippingLongLine = false;
        chunk = chunk.slice(newline + 1);
      }
      this.stderrTail += chunk;
      if (this.stderrTail.length > 4096) {
        const tail = this.stderrTail.slice(-4096);
        const newline = tail.indexOf("\n");
        this.skippingLongLine = newline < 0;
        this.stderrTail = newline < 0 ? "[long line omitted]" : tail.slice(newline + 1);
      }
    });

    this.child.on("error", (err) => {
      this.spawnFailed = this.child.pid === undefined;
      this.failAll(`Codex app-server ${this.spawnFailed ? "spawn" : "process"} error: ${this.sanitize(err.message)}`);
    });

    const finalizeExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.closed) return;
      this.flushTrailingStdout();
      const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      const diagnostic = this.recordExit("codex-app-server", code, signal, this.stderrTail);
      this.failAll("Codex app-server exited with " + detail + " " + JSON.stringify(diagnostic));
    };

    this.child.once("exit", (code, signal) => {
      if (this.closed) return;
      // Fence the process immediately, even while inherited stderr pipes drain.
      this.exiting = true;
      if (this.stdoutEofTimer) clearTimeout(this.stdoutEofTimer);
      this.exitDrainTimer = setTimeout(() => {
        this.exitDrainTimer = null;
        finalizeExit(code, signal);
      }, 250);
      this.exitDrainTimer.unref?.();
    });

    this.child.once("close", (code, signal) => {
      finalizeExit(code, signal);
    });
  }

  private recordExit(role: CodexProcessDiagnostic["role"], exitCode: number | null,
    signal: NodeJS.Signals | null, stderr: string): CodexProcessDiagnostic {
    const diagnostic: CodexProcessDiagnostic = {
      runId: this.context.runId, role, stage: this.context.stage, instanceId: this.instanceId,
      pid: role === "codex-app-server" ? this.child.pid ?? null : null,
      pooled: this.context.pooled, quarantined: true, lastRpc: this.lastRpc, exitCode, signal,
      cwd: directoryState(this.context.cwd), privateTmp: directoryState(this.privateTmp, true),
      stderrTail: this.sanitize(stderr).trim().slice(-240),
    };
    processExitChannel.publish(diagnostic);
    this.handlers.onDiagnostic?.(diagnostic);
    return diagnostic;
  }

  /** RPCs cannot see thread-local overrides. Check the actual lease first and
   * use a no-turn sibling only for grants different from this server's argv. */
  async probeExecutionLease(policy: ExecutionPolicy, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { cwd, temp } = policy;
    const cwdState = directoryState(cwd);
    const tmpState = directoryState(temp, true);
    if (cwd !== this.context.cwd || temp !== this.privateTmp || cwdState !== "ready" || tmpState !== "ready") {
      throw new Error("Invalid execution lease (cwd=" + cwdState + ", privateTmp=" + tmpState + ")");
    }
    let sibling: CodexAppServer | undefined;
    let canaryDir: string | undefined;
    const abort = () => { void sibling?.stop(); };
    const incompatible = () => new CodexCompatibilityError(
      "Codex preflight failed to verify the isolated permission profile. Check the installed CLI and toolchain.");
    try {
      signal.throwIfAborted();
      const read = async (server: CodexAppServer) =>
        (await server.request<{ config?: Record<string, unknown> }>("config/read", { cwd }, 15_000))?.config;
      const config = await read(this);
      if (!config || !this.startupPolicy || !matchesExecutionPolicy(config, this.startupPolicy)) throw incompatible();
      signal.throwIfAborted();
      if (this.startupPolicy.fingerprint !== policy.fingerprint) {
        sibling = new CodexAppServer(this.binaryPath, cwd, this.env, {
          context: { ...this.context, pooled: false },
        }, this.spawnSpec, policy, this.delegationConfig);
        signal.addEventListener("abort", abort, { once: true });
        await sibling.initialize(20_000);
        if (!matchesExecutionPolicy(await read(sibling), policy)) throw incompatible();
      }
      let canary: string | undefined;
      if (policy.refinement) {
        canaryDir = await createCanaryDirectory(policy);
        canary = path.join(canaryDir, "outside");
      }
      signal.throwIfAborted();
      const target = sibling ?? this;
      const probe = await target.request<{ exitCode: number; stdout?: string; stderr?: string }>(
        "command/exec", shellProbe(policy, canary, this.env), 5_000);
      if (probe?.exitCode !== 0) {
        const code = Number.isInteger(probe?.exitCode) ? probe.exitCode : null;
        // Probe stderr can include arbitrary paths and environment values.
        const diagnostic = target.recordExit("codex-probe-shell", code, null,
          code === 134 ? "Shell aborted" : "Check sandbox and installed runtime access");
        if (sibling) this.handlers.onDiagnostic?.(diagnostic);
        throw new CodexCompatibilityError("Isolated shell probe failed (exit " + (code ?? "unknown") +
          ") " + diagnostic.stderrTail);
      }
      if (probe.stdout?.trim() !== "pm-ok" || this.isClosed()) throw incompatible();
      return config;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CodexCompatibilityError) throw error;
      throw incompatible();
    } finally {
      signal.removeEventListener("abort", abort);
      if (canaryDir) await rm(canaryDir, { recursive: true, force: true }).catch(() => {});
      await sibling?.stop();
    }
  }

  sanitize(message: string): string {
    return redactSecrets(scrubMediaProviderText(message), this.processSecrets)
      .replace(/(?:[a-z]:[\\/]|\/)[^\s"']+/giu, "[path]")
      .replace(/\b(?:password|secret|token)\s*[:=]\s*\S+/giu, "[redacted]")
      .replace(/[\u0000-\u001f]+/gu, " ");
  }

  private flushTrailingStdout(): void {
    if (this.stdoutParts.length === 0) return;
    const line = this.stdoutParts.join("").trim();
    const oversized = this.stdoutBytes > CodexAppServer.MAX_STDOUT_FRAME_BYTES;
    this.stdoutParts.length = 0;
    this.stdoutBytes = 0;
    if (line || oversized) this.handleLine(line, oversized);
  }

  private consumeStdout(chunk: string): void {
    const parts = chunk.split("\n");
    for (const [index, part] of parts.entries()) {
      if (this.closed) return;
      this.stdoutBytes += Buffer.byteLength(part);
      if (this.stdoutBytes > CodexAppServer.MAX_STDOUT_FRAME_BYTES + (this.imageEcho?.bytes ?? 0)) {
        return this.rejectOversizedFrame();
      }
      if (part) this.stdoutParts.push(part);
      if (index === parts.length - 1) break;
      this.flushTrailingStdout();
    }
  }

  private rejectOversizedFrame(): void {
    this.stdoutParts.length = 0;
    this.stdoutBytes = 0;
    this.failAll("Codex app-server stdout frame exceeded 16 MiB limit");
    void this.stop();
  }

  private expectImageEcho(requestId: number, params: Record<string, unknown>): void {
    this.imageEcho = undefined;
    if (typeof params.threadId !== "string" || !Array.isArray(params.input)) return;
    const urls = params.input.filter(i => i?.type === "image").map(i => i.url);
    if (!urls.length || urls.length > MAX_VISUAL_REVIEW_FRAMES ||
        !urls.every(url => typeof url === "string" && url.startsWith("data:image/"))) return;
    const bytes = urls.reduce((sum, url) => sum + Buffer.byteLength(url), 0);
    // Allow for base64 padding and the data URL headers, without retaining the payload.
    if (bytes > Math.ceil(MAX_VISUAL_REVIEW_BYTES / 3) * 4 + urls.length * 64) return;
    this.imageEcho = { requestId, threadId: params.threadId, bytes, started: false, raw: false,
      hashes: urls.map(url => createHash("sha256").update(url).digest("hex")) };
  }

  private handleLine(line: string, oversized: boolean): void {
    let msg: Record<string, unknown> | undefined;
    try {
      msg = asRecord(JSON.parse(line));
    } catch {
      // Ignore malformed ordinary lines, never an oversized one.
    }
    if (!msg) return oversized ? this.rejectOversizedFrame() : undefined;
    const echo = this.imageEcho;
    if (echo) {
      if (msg.id === echo.requestId) {
        const turnId = asRecord(asRecord(msg.result)?.turn)?.id;
        if (typeof turnId === "string") echo.turnId = turnId;
        else this.imageEcho = undefined;
      }
      const params = asRecord(msg.params);
      const item = asRecord(params?.item);
      const start = msg.method === "item/started";
      const raw = this.handlers.blindReview && msg.method === "rawResponseItem/completed" &&
        item?.type === "message" && item.role === "user";
      const userEcho = msg.id === undefined && params?.threadId === echo.threadId &&
        (raw || ((start || msg.method === "item/completed") && item?.type === "userMessage"));
      if (oversized) {
        if (!userEcho || (start && echo.started) || (raw && echo.raw) ||
            !Array.isArray(item?.content) || typeof params?.turnId !== "string" || !params.turnId ||
            (echo.turnId && echo.turnId !== params.turnId)) return this.rejectOversizedFrame();
        echo.turnId = params.turnId;
        const urls = item.content.filter(entry => entry?.type === (raw ? "input_image" : "image"))
          .map(entry => raw ? entry.image_url : entry.url);
        if (urls.length !== echo.hashes.length || urls.some((url, i) => typeof url !== "string" ||
            createHash("sha256").update(url).digest("hex") !== echo.hashes[i])) return this.rejectOversizedFrame();
      }
      if (userEcho && raw) echo.raw = true;
      if (userEcho && start) echo.started = true;
      if ((userEcho && !start && !raw) || msg.method === "turn/completed") this.imageEcho = undefined;
    } else if (oversized) return this.rejectOversizedFrame();

    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod) {
      const numId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const waiter = this.pending.get(numId);
      if (!waiter) return;
      this.pending.delete(numId);
      clearTimeout(waiter.timer);
      if (msg.error !== undefined && msg.error !== null) {
        const errObj = asRecord(msg.error);
        const errMsg =
          typeof errObj?.message === "string"
            ? errObj.message
            : JSON.stringify(msg.error);
        waiter.reject(new CodexRpcError(errMsg));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    if (hasMethod && hasId) {
      const id = msg.id as string | number;
      const method = msg.method as string;
      const params = asRecord(msg.params) ?? {};
      if (!this.handlers.onServerRequest) {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unhandled server request: ${method}` },
        });
        return;
      }
      void Promise.resolve(this.handlers.onServerRequest(id, method, params))
        .then((result) => {
          this.sendRaw({ jsonrpc: "2.0", id, result: result ?? {} });
        })
        .catch((err) => {
          this.sendRaw({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        });
      return;
    }

    if (hasMethod) {
      this.handlers.onNotification?.(msg.method as string, asRecord(msg.params) ?? {});
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (this.isClosed() || this.child.killed || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      if (typeof payload.method === "string") this.lastRpc = payload.method;
    } catch {
      // Pipe already closed
    }
  }

  private failAll(message: string): void {
    if (this.closed) return;
    if (this.handlers.blindReview && process.platform === "darwin" &&
        (!this.lastRpc || this.lastRpc === "initialize") &&
        (this.spawnFailed || this.stderrTail.includes("sandbox-exec:"))) {
      message = "REVIEW_ISOLATION: Cannot start the isolated review process";
    }
    this.closed = true;
    if (this.exitDrainTimer) {
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = null;
    }
    if (this.stdoutEofTimer) {
      clearTimeout(this.stdoutEofTimer);
      this.stdoutEofTimer = null;
    }
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
    this.pending.clear();
    this.handlers.onExit?.(message);
  }

  setHandlers(next: CodexAppServerHandlers): void {
    this.imageEcho = undefined;
    this.handlers = next;
    if (next.context) {
      this.context = next.context;
      this.lastRpc = null;
      this.stderrTail = "";
      this.skippingLongLine = false;
    }
  }

  isClosed(): boolean {
    return this.closed || this.exiting || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  /** Only negotiate during process startup, never replay a thread, turn or
   * tool. A legacy parser must explicitly reject a newer key. Diagnosis
   * additionally checks all three resolved switches on its own thread. */
  async initializeForCreation(timeoutMs: number, replace: (server: CodexAppServer) => void) {
    let current: CodexAppServer = this;
    for (;;) {
      try {
        await current.initialize(timeoutMs);
        return;
      } catch (err) {
        const message = current.stderrTail + "\n" + (err instanceof Error ? err.message : "");
        const key = /unknown configuration field [`'"](agents\.enabled|features\.multi_agent_v2)[`'"] for -c/i
          .exec(message)?.[1] as "agents.enabled" | "features.multi_agent_v2" | undefined;
        if (!key || !Object.hasOwn(current.delegationConfig, key) || current.stopPromise) throw err;
        const next = { ...current.delegationConfig };
        delete next[key];
        await current.stop();
        current = new CodexAppServer(this.binaryPath, this.cwd, this.env, this.handlers, this.spawnSpec, this.startupPolicy, next);
        replace(current);
      }
    }
  }

  /** Do not treat unsupported overrides as proof that the feature is off. */
  delegationFor(config: Record<string, unknown> | undefined) {
    const agents = asRecord(config?.agents);
    const features = asRecord(config?.features);
    if ((!Object.hasOwn(this.delegationConfig, "agents.enabled") && agents?.enabled === true) ||
        (!Object.hasOwn(this.delegationConfig, "features.multi_agent_v2") && features?.multi_agent_v2 === true)) {
      throw new CodexCompatibilityError("Cannot disable configured native delegation");
    }
    return this.delegationConfig;
  }

  async initialize(timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const res = await this.request<Record<string, unknown>>(
      "initialize",
      {
        clientInfo: {
          name: "pressmake",
          title: "Press Make",
          version: "0.1.0",
        },
        capabilities: { experimentalApi: true },
      },
      timeoutMs,
    );
    this.notify("initialized");
    return res ?? {};
  }

  request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number | null = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<T> {
    if (this.isClosed()) {
      return Promise.reject(new Error(`Codex app-server is closed (cannot call ${method})`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer?.unref?.();
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      if (method === "turn/start") this.expectImageEcho(id, params);
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    });
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.closed = true;
    this.stopPromise = (async () => {
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Codex app-server stopped"));
      }
      this.pending.clear();
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      const pid = this.child.pid;
      if (this.spawnFailed) return;
      const waitForClose = (timeoutMs: number) =>
        new Promise<boolean>((resolve) => {
          if (this.spawnFailed || this.child.exitCode !== null || this.child.signalCode !== null) {
            resolve(true);
            return;
          }
          const onClose = () => {
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(() => {
            this.child.off("close", onClose);
            resolve(false);
          }, timeoutMs);
          timer.unref?.();
          this.child.once("close", onClose);
        });
      try {
        if (process.platform !== "win32" && pid) {
          process.kill(-pid, "SIGTERM");
        } else {
          this.child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
      const exitedGracefully = await waitForClose(1_200);
      if (!exitedGracefully && this.child.exitCode === null && this.child.signalCode === null) {
        try {
          if (process.platform !== "win32" && pid) {
            process.kill(-pid, "SIGKILL");
          } else {
            this.child.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
        await waitForClose(1_000);
      }
      await settleProcessGroup(pid);
    })();
    return this.stopPromise;
  }
}

export async function checkCodexCompatibility(
  server: CodexAppServer,
  probeDir: string,
  timeoutMs = 20_000,
): Promise<{
  discoveredMcpServers: string[];
  capabilities: { apps: boolean; hooks: boolean; multiAgent: boolean };
}> {
  const read = await server.request<{ config?: Record<string, unknown> }>(
    "config/read",
    { cwd: probeDir },
    timeoutMs,
  );
  const config: Record<string, unknown> = {
    notify: [],
    ...CODEX_ISOLATION_CONFIG,
    ...server.delegationFor(read?.config),
  };
  const allMcpServers = Object.keys(asRecord(read?.config?.mcp_servers) ?? {}).sort();
  for (const name of allMcpServers) {
    config[`mcp_servers.${name}.enabled`] = false;
  }
  const discoveredMcpServers = allMcpServers.filter((name) => !/^pressmake(?:[-_]|$)/i.test(name));
  const features = asRecord(read?.config?.features) ?? {};
  const capabilities = {
    apps: Boolean(features.apps),
    hooks: Boolean(features.hooks),
    multiAgent: false, // The studio never delegates to native child threads.
  };
  const response = await server.request<{
    thread?: { id?: string };
    activePermissionProfile?: { id?: string };
  }>(
    "thread/start",
    {
      cwd: probeDir,
      ephemeral: true,
      approvalPolicy: "never",
      permissions: ":read-only",
      config,
      dynamicTools: [
        {
          type: "function",
          name: "pressmake_compatibility_probe",
          description: "Compatibility probe only; no turn is sent.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    },
    timeoutMs,
  );
  requireCodexPermissionProfile(response, ":read-only");
  if (!response.thread?.id) {
    throw new CodexCompatibilityError("Codex did not return a thread ID for compatibility probe");
  }
  return { discoveredMcpServers, capabilities };
}

export async function listCodexModels(
  server: CodexAppServer,
  timeoutMs = 15_000,
): Promise<CodexModelInfo[]> {
  const res = await server.request<{ data?: unknown[] }>("model/list", {}, timeoutMs);
  const items = Array.isArray(res?.data) ? res.data : [];
  const models: CodexModelInfo[] = [];
  for (const raw of items) {
    const rec = asRecord(raw);
    if (!rec || rec.hidden === true) continue;
    const id = typeof rec.id === "string" ? rec.id : typeof rec.model === "string" ? rec.model : null;
    if (!id) continue;
    const displayName =
      typeof rec.displayName === "string" && rec.displayName.trim() ? rec.displayName.trim() : id;
    const efforts: string[] = [];
    if (Array.isArray(rec.supportedReasoningEfforts)) {
      for (const eff of rec.supportedReasoningEfforts) {
        const er = asRecord(eff);
        if (typeof er?.reasoningEffort === "string") {
          efforts.push(er.reasoningEffort);
        }
      }
    }
    const serviceTiers: Array<{ id: string; name: string; description?: string }> = [];
    if (Array.isArray(rec.serviceTiers)) {
      for (const tier of rec.serviceTiers) {
        const tr = asRecord(tier);
        const tid = typeof tr?.id === "string" ? tr.id.trim() : "";
        const tname = typeof tr?.name === "string" ? tr.name.trim() : tid;
        if (tid && !serviceTiers.some((s) => s.id === tid)) {
          serviceTiers.push({
            id: tid,
            name: tname || tid,
            ...(typeof tr?.description === "string" && tr.description.trim()
              ? { description: tr.description.trim() }
              : {}),
          });
        }
      }
    }
    models.push({ id, displayName, reasoningEfforts: [...new Set(efforts)], serviceTiers,
      ...(rec.isDefault === true ? { isDefault: true } : {}),
      ...(Array.isArray(rec.inputModalities) ? { supportsImages: rec.inputModalities.includes("image") } : {}) });
  }
  return models;
}

export async function probeCodexStatus(opts?: {
  diagnosticModelId?: string;
  diagnosticEffort?: string;
  diagnosticTier?: string;
  binaryPath?: string;
  env?: Record<string, string>;
  spawnSpec?: CodexSpawnSpec;
}): Promise<CodexDiscoveryStatus> {
  const checkedAt = new Date().toISOString();
  const env = opts?.env ?? buildCodexChildEnv();
  const resolved = opts?.spawnSpec
    ? {
        path: opts.spawnSpec.command,
        realPath: opts.spawnSpec.command,
        source: "manual" as const,
        version: "test-fixture",
      }
    : await resolveCodexBinary({
        ...(opts?.binaryPath ? { overridePath: opts.binaryPath } : {}),
        env,
      });

  if (!resolved) {
    return {
      found: false,
      binaryPath: null,
      realPath: null,
      source: "none",
      version: null,
      compatible: false,
      signedIn: false,
      accountEmail: null,
      models: [],
      discoveredMcpServers: [],
      imageGenerationAvailable: false,
      diagnostic: opts?.binaryPath
        ? `指定的 Codex 路径不可用：${opts.binaryPath}`
        : "未检测到本机 Codex CLI（可安装 Codex / ChatGPT 桌面端或运行 npm i -g @openai/codex 后点击重新检测）",
      checkedAt,
    };
  }

  const login = opts?.spawnSpec
    ? { status: "signed-in" as const, billing: "subscription" as const }
    : await probeCodexLoginStatus(resolved.path, env);

  const probeDir = await mkdtemp(path.join(resolveHealthyTempDir(env), "pressmake-codex-probe-"));
  const executable = process.platform === "darwin" ? resolved.realPath : resolved.path;
  let server: CodexAppServer | null = null;
  try {
    server = new CodexAppServer(executable, probeDir, env, {}, opts?.spawnSpec);
    await server.initializeForCreation(15_000, replacement => { server = replacement; });
    const compat = await checkCodexCompatibility(server, probeDir, 15_000);

    const [models, accountRes] = await Promise.all([
      listCodexModels(server, 15_000).catch(() => [] as CodexModelInfo[]),
      server
        .request<{
          userId?: unknown;
          account?: {
            email?: unknown;
            id?: unknown;
            planType?: unknown;
            authMode?: unknown;
            type?: unknown;
          } | null;
        }>("account/read", {}, 10_000)
        .catch(() => null),
    ]);

    const acct = accountRes?.account ?? null;
    const email = typeof acct?.email === "string" && acct.email.trim() ? acct.email.trim() : null;
    const hasVerifiedAccount = Boolean(
      acct &&
        (email ||
          (typeof acct.id === "string" && acct.id.trim()) ||
          (typeof acct.planType === "string" && acct.planType.trim()) ||
          (typeof acct.authMode === "string" && acct.authMode.trim()) ||
          (typeof acct.type === "string" && acct.type.trim())),
    );
    // NEVER infer signed-in state from `models.length > 0` (blank CODEX_HOME still returns catalog models!)
    const signedIn =
      login.status === "signed-out"
        ? false
        : login.status === "signed-in" || hasVerifiedAccount;
    const candidate = opts?.diagnosticModelId || models.find(m => m.isDefault)?.id;
    let isolatedRepairModel: string | undefined;
    const identifiable = acct && [accountRes?.userId, acct.id, email].some(v => typeof v === "string" && v.trim());
    if (signedIn && identifiable && candidate && !opts?.spawnSpec && process.platform === "darwin") {
      try {
        // Pinned account and disposable thread, no model turn or tool execution.
        const { probeDiagnosticThread } = await import("./repair-assistance.js");
        if (await probeDiagnosticThread(server, probeDir, candidate, {
          ...(opts?.diagnosticEffort ? { effort: opts.diagnosticEffort } : {}),
          ...(opts?.diagnosticTier ? { tier: opts.diagnosticTier } : {}),
        })) isolatedRepairModel = candidate;
      } catch { /* ordinary discovery is independent of optional diagnosis */ }
    }
    const diagnostic = !signedIn
      ? "检测到 Codex CLI，但尚未登录；请在终端运行 `codex login` 登录后点击重新检测。"
      : null;

    return {
      found: true,
      binaryPath: resolved.path,
      realPath: resolved.realPath,
      source: resolved.source,
      version: resolved.version,
      compatible: true,
      signedIn,
      accountEmail: email,
      models,
      discoveredMcpServers: compat.discoveredMcpServers,
      capabilities: compat.capabilities,
      ...(isolatedRepairModel ? { isolatedRepairModel } : {}),
      imageGenerationAvailable: signedIn && login.billing !== "api-key",
      diagnostic,
      checkedAt,
    };
  } catch (err) {
    return {
      found: true,
      binaryPath: resolved.path,
      realPath: resolved.realPath,
      source: resolved.source,
      version: resolved.version,
      compatible: false,
      signedIn: login.status === "signed-in",
      accountEmail: null,
      models: [],
      discoveredMcpServers: [],
      imageGenerationAvailable: false,
      diagnostic: err instanceof Error ? err.message : String(err),
      checkedAt,
    };
  } finally {
    await server?.stop();
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
  }
}
