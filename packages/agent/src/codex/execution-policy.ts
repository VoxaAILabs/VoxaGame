import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getCodexHomeDir } from "./discovery.js";

type Access = "none" | "read" | "write";
export type RuntimeTools = Partial<Record<"node" | "rg" | "tsc", string>>;
export interface PrivateRuntime {
  readonly tools: Readonly<RuntimeTools>;
  readonly reads: readonly string[];
}

export interface ExecutionPolicyInput {
  mode: "execute" | "plan" | "text";
  blind: boolean;
  refinement: boolean;
  cwd: string;
  temp: string;
  denies: readonly string[];
  networkAllowed: boolean;
  skillsRoot?: string;
  runtime?: PrivateRuntime;
  platform: NodeJS.Platform;
}

/** All paths have been resolved by the host. No CLI, environment or filesystem lookups here. */
export function buildExecutionPolicy(input: ExecutionPolicyInput) {
  const { mode, blind, refinement, cwd, temp, denies, runtime, skillsRoot } = input;
  const execute = mode === "execute";
  const paths = input.platform === "win32" ? path.win32 : path.posix;
  const normalized = (p: string) => {
    if (!paths.isAbsolute(p) || /[\x00-\x1f*?[\]]/.test(p)) throw new Error("Invalid Codex policy path");
    return paths.normalize(p);
  };
  const contains = (base: string, target: string) => {
    const rel = paths.relative(base, target);
    return !paths.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + paths.sep);
  };
  if ((blind && (mode !== "text" || skillsRoot)) || (refinement && (!execute || blind)) ||
      (runtime && !refinement) || (execute && (contains(normalized(cwd), normalized(temp)) || contains(temp, cwd)))) {
    throw new Error("Invalid Codex execution policy");
  }

  for (const tool of Object.values(runtime?.tools ?? {})) {
    if (!runtime?.reads.some(dir => contains(dir, normalized(tool)))) throw new Error("Unverified Codex runtime tool");
  }
  const profile = execute ? "pressmake-workspace" : "pressmake-plan-read-only";
  const filesystem: Record<string, Access> = { ":root": blind || refinement ? "none" : "read" };
  if (refinement) {
    filesystem[":minimal"] = "read";
    for (const grant of [...(runtime?.reads ?? []), ...(skillsRoot ? [skillsRoot] : [])]) {
      const dir = normalized(grant);
      if (paths.parse(dir).root === dir || contains(dir, cwd) || contains(dir, temp) ||
          contains(cwd, dir) || contains(temp, dir) || denies.some(deny => contains(deny, dir) || contains(dir, deny))) {
        throw new Error("Unsafe Codex runtime grant");
      }
      filesystem[dir] = "read";
    }
  }
  if (execute) {
    filesystem[normalized(cwd)] = "write";
    filesystem[normalized(temp)] = "write";
  }
  for (const deny of denies) {
    const dir = normalized(deny);
    if (execute && (contains(dir, cwd) || contains(dir, temp))) throw new Error("Conflicting Codex denial");
    filesystem[dir] = "none";
  }
  const network = Object.freeze({ enabled: execute && !refinement && input.networkAllowed });
  const grants = Object.freeze({ filesystem: Object.freeze(filesystem), network });
  const permissions = Object.freeze({ [profile]: grants });
  const tools = Object.freeze({ ...runtime?.tools });
  const fingerprint = createHash("sha256").update(JSON.stringify([permissions, tools])).digest("hex");
  return Object.freeze({ cwd, temp, profile, permissions, grants, tools, refinement, fingerprint });
}

export type ExecutionPolicy = ReturnType<typeof buildExecutionPolicy>;

/** Resolve the nearest existing parent too, e.g. a symlinked home with no WAL yet. */
async function canonicalPath(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (err) {
    const parent = path.dirname(file);
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === file) {
      throw new Error("Cannot verify Codex denial path");
    }
    return path.join(await canonicalPath(parent), path.basename(file));
  }
}

export async function resolveCodexDenials(
  env: Record<string, string>, metadata: readonly string[], refinement: boolean,
): Promise<string[]> {
  const homes = new Set([getCodexHomeDir(env), path.join(env.HOME || env.USERPROFILE || os.homedir(), ".codex")]);
  const paths = new Set(metadata);
  for (const home of homes) {
    if (refinement) paths.add(home);
    for (const name of ["memories", "memories_v2", "memories_extensions"]) paths.add(path.join(home, name));
    for (const db of ["memories_1.sqlite", "memories_v2_1.sqlite"]) {
      const file = path.resolve(home, db);
      for (const target of new Set([file, await canonicalPath(file)])) {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) paths.add(target + suffix);
      }
    }
  }
  const logical = [...paths].map(p => path.resolve(p));
  return [...new Set([...logical, ...await Promise.all(logical.map(canonicalPath))])];
}

/** Each override is one argv value, including the whole filesystem table. */
export function executionPolicyArgs({ profile, grants }: ExecutionPolicy): string[] {
  const quote = (s: string) => JSON.stringify(s).replaceAll("\x7f", "\\u007f");
  const table = Object.entries(grants.filesystem).map(([k, v]) => quote(k) + "=" + quote(v)).join(",");
  return [
    "-c", "default_permissions=" + quote(profile),
    "-c", "permissions." + profile + ".filesystem={" + table + "}",
    "-c", "permissions." + profile + ".network.enabled=" + grants.network.enabled,
    "-c", "project_doc_max_bytes=0",
  ];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Codex 0.178 reports none as deny and emits nullable defaults alongside the grants. */
export function matchesExecutionPolicy(config: unknown, { profile, grants }: ExecutionPolicy): boolean {
  const cfg = record(config);
  const actual = record(record(cfg?.permissions)?.[profile]);
  const files = record(actual?.filesystem);
  const network = record(actual?.network);
  if (!files || cfg?.default_permissions !== profile || cfg.project_doc_max_bytes !== 0 ||
      actual?.extends != null || actual?.workspace_roots != null || actual?.credentials != null ||
      network?.enabled !== grants.network.enabled ||
      Object.entries(network).some(([key, value]) => key !== "enabled" && value != null)) return false;
  const entries = Object.entries(files).filter(([key, value]) => key !== "glob_scan_max_depth" || value !== null);
  return entries.length === Object.keys(grants.filesystem).length &&
    entries.every(([key, value]) => Object.hasOwn(grants.filesystem, key) &&
      grants.filesystem[key] === (value === "deny" ? "none" : value));
}

/** Script text is fixed. All paths are data, including tool paths. No project or user startup scripts. */
export function shellProbe(policy: ExecutionPolicy, canary: string | undefined, host: Record<string, string>,
  platform: NodeJS.Platform = process.platform) {
  const { cwd, temp, tools } = policy;
  const win = platform === "win32";
  const env: Record<string, string> = {
    TMPDIR: temp, TEMP: temp, TMP: temp, PM_PROBE_CWD: cwd,
    NODE_OPTIONS: "", NODE_PATH: "", RIPGREP_CONFIG_PATH: "",
    ...(canary ? { PM_CANARY: canary } : {}),
  };
  const system = path.win32.join(host.SystemRoot || host.SYSTEMROOT || "C:\\Windows", "System32");
  const checks = win ? [
    'if not exist . exit /b 1',
    'if /i not "%CD%"=="%PM_PROBE_CWD%" exit /b 2',
    'if not exist "%TEMP%\\." exit /b 3',
    '"%SystemRoot%\\System32\\icacls.exe" "%TEMP%" >nul || exit /b 4',
    ...(canary ? ['type "%PM_CANARY%" >nul 2>nul && exit /b 5'] : []),
  ] : [
    'test -r .', 'test -x .', 'test -d "$TMPDIR"', 'test -w "$TMPDIR"',
    'test "$(pwd -P)" = "$PM_PROBE_CWD"', '/bin/ls -d . >/dev/null',
    ...(canary ? ['! ( : < "$PM_CANARY" ) 2>/dev/null'] : []),
  ];
  const variable = (key: string) => win ? '"%' + key + '%"' : '"$' + key + '"';
  for (const name of ["node", "rg", "tsc"] as const) {
    const tool = tools[name];
    if (!tool) continue;
    const key = "PM_" + name.toUpperCase();
    env[key] = tool;
    const executable = (name === "tsc" ? variable("PM_NODE") + " " : "") + variable(key);
    const args = name === "node" ? ' -p "process.version" ' : " --version ";
    checks.push(executable + args + (win ? ">nul || exit /b 6" : ">/dev/null"));
  }
  if (win && tools.node) {
    checks.push('"%PM_NODE%" -e "require(\'fs\').accessSync(process.env.TEMP,2)" || exit /b 7');
  }
  const command = win
    ? [path.win32.join(system, "cmd.exe"), "/d", "/v:off", "/c", [...checks, "echo pm-ok"].join(" & ")]
    : [platform === "darwin" ? "/bin/zsh" : "/bin/sh", "-fc", [...checks, "echo pm-ok"].join(" && ")];
  return { command, cwd, env, permissionProfile: policy.profile, timeoutMs: 3_000, outputBytesCap: 512 };
}
