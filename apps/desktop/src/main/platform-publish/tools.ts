import { spawn, execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PublishFailure } from "../../shared/ipc-contract.js";

export class ToolError extends Error {
  constructor(readonly code: PublishFailure) { super(code); }
}
export interface Tool {
  file: string;
  args: string[];
  version: string;
  signature?: "wechat" | "douyin";
}
export type Inventory = Partial<Record<"wechat" | "douyin" | "tmg" | "taptap" | "ci", Tool>> & {
  tma?: boolean;
  batch?: boolean;
};

const windows = process.platform === "win32";
const programs = "C:\\Program Files";
const system = "C:\\Windows\\System32";
const prefixes = windows ? [path.join(programs, "nodejs")] : ["/opt/homebrew", "/usr/local", "/usr"];
const apps = windows ? programs : "/Applications";
const safe = (value: string) => !/[\x00-\x1f\x7f]/.test(value);
export function inside(dir: string, file: string) {
  const rel = path.relative(dir.toLowerCase(), file.toLowerCase());
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

// Resolve npm links only into the same installation. Never consult PATH or use project dependencies.
async function trusted(root: string, file: string, workspace: string, directory = false) {
  const actual = await realpath(file);
  const info = await lstat(actual);
  if (!safe(actual) || !inside(root, actual) || inside(workspace, actual) ||
      (directory ? !info.isDirectory() : !info.isFile()) || (!windows && (info.mode & 2))) throw new ToolError("NO_TOOL");
  return actual;
}
export async function detectTools(workspaceDir: string, roots = prefixes, appRoot = apps): Promise<Inventory> {
  const workspace = await realpath(workspaceDir);
  const found: Inventory = {};
  for (const root of roots) {
    const modules = path.join(root, windows ? "node_modules" : "lib/node_modules");
    for (const [key, name, bin, entry] of [
      ["tmg", "tt-minigame-ide-cli", "tmg", "bin/tmg.js"],
      ["taptap", "@taptap/cli", "taptap-cli", "scripts/run.js"],
      ["ci", "miniprogram-ci", "miniprogram-ci", "bin/miniprogram-ci.js"],
    ] as const) {
      if (found[key]) continue;
      try {
        const dir = path.join(modules, name);
        const manifest = await trusted(dir, path.join(dir, "package.json"), workspace);
        const pkg = JSON.parse(await readFile(manifest, "utf8"));
        if (pkg.name !== name || pkg.bin?.[bin]?.replace(/^\.\//, "") !== entry ||
            !/^\d+\.\d+\.\d+$/.test(pkg.version) || (key === "tmg" && pkg.version !== "2.1.2")) continue;
        const script = await trusted(dir, path.join(dir, entry), workspace);
        const file = await trusted(root, path.join(root, windows ? "node.exe" : "bin/node"), workspace);
        found[key] = { file, args: [script], version: pkg.version };
      } catch { /* Missing or incompatible installation. */ }
    }
    found.tma ||= Boolean(await trusted(root, path.join(root, windows ? "tma.cmd" : "bin/tma"), workspace).catch(() => null));
  }
  for (const [vendor, name] of [["wechat", "wechatwebdevtools"], ["douyin", "ByteDanceMicroApp"], ["douyin", "DouyinIDE"]] as const) {
    try {
      const bundle = await trusted(appRoot, path.join(appRoot, name + ".app"), workspace, true);
      const file = vendor === "wechat"
        ? await trusted(bundle, path.join(bundle, "Contents/MacOS/cli"), workspace)
        : "/usr/bin/open";
      await trusted(bundle, path.join(bundle, "Contents/Info.plist"), workspace);
      found[vendor] = { file, args: vendor === "wechat" ? [] : ["-a", bundle], signature: vendor, version: "signed" };
    } catch { /* Manual import is always available. */ }
  }
  // Batch files require cmd.exe interpolation. Detect the installation for manual import only.
  if (windows) found.batch = Boolean(await trusted(appRoot, path.join(appRoot, "Tencent", "wechatwebdevtools", "cli.bat"), workspace).catch(() => null));
  return found;
}

function environment() {
  const env: NodeJS.ProcessEnv = { PATH: windows ? system : "/usr/bin:/bin", HOME: os.homedir() };
  for (const name of ["LANG", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

function killTree(pid: number) {
  if (windows) {
    execFile(path.join(system, "taskkill.exe"), ["/pid", String(pid), "/t", "/f"], {
      windowsHide: true, env: environment(), timeout: 5000,
    }, () => {});
  } else {
    try { process.kill(-pid, "SIGKILL"); } catch { /* Already closed. */ }
  }
}

// Never send output, paths, spawn errors or environment variables to the renderer or logs.
export async function runTool(tool: Tool, args: string[], cwd: string, signal: AbortSignal, timeout = 60_000) {
  if (signal.aborted) throw new ToolError("CANCELLED");
  const argv = [...tool.args, ...args];
  if (!path.isAbsolute(tool.file) || !path.isAbsolute(cwd) || ![tool.file, cwd, ...argv].every(safe) ||
      /\.(bat|cmd|ps1)$/i.test(tool.file)) throw new ToolError("SECURITY_ERROR");
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn(tool.file, argv, {
      cwd, shell: false, detached: !windows, windowsHide: true, env: environment(), stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let failed: PublishFailure | undefined;
    const read = (chunk: Buffer) => { if (output.length < 16384) output += chunk.toString().slice(0, 16384 - output.length); };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    const stop = (code: PublishFailure) => {
      failed ??= code;
      if (child.pid) killTree(child.pid);
    };
    const abort = () => stop("CANCELLED");
    const timer = setTimeout(() => stop("TIMEOUT"), timeout);
    signal.addEventListener("abort", abort, { once: true });
    child.on("error", () => { failed ??= "TOOL_FAILED"; });
    child.once("close", code => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (failed) return reject(new ToolError(failed));
      resolve({
        code: code ?? -1,
        output: output.replace(/((?:authorization|token|cookie|password|secret|api[_-]?key)["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^"'\s,}]+/gi, "$1[redacted]")
          .replace(/(?:bearer\s+|sk-)[\w.-]+/gi, "[redacted]").slice(0, 16384),
      });
    });
  });
}

export async function verifyApp(tool: Tool, cwd: string, signal: AbortSignal) {
  if (!tool.signature) return;
  const bundle = tool.signature === "wechat" ? path.resolve(tool.file, "../../..") : tool.args[1]!;
  const requirement = tool.signature === "wechat"
    ? 'anchor apple generic and identifier "com.tencent.webplusdevtools" and certificate leaf[subject.OU] = "FN2V63AD2J"'
    : "anchor apple generic";
  const check = await runTool({ file: "/usr/bin/codesign", args: [], version: "system" },
    ["--verify", "--deep", "--strict", "-R=" + requirement, bundle], cwd, signal);
  const info = await runTool({ file: "/usr/bin/codesign", args: [], version: "system" },
    ["-dv", "--verbose=2", bundle], cwd, signal);
  const version = await runTool({ file: "/usr/libexec/PlistBuddy", args: [], version: "system" },
    ["-c", "Print CFBundleShortVersionString", path.join(bundle, "Contents/Info.plist")], cwd, signal);
  if (check.code || info.code || version.code || !/^\d+(?:\.\d+){1,4}$/.test(version.output.trim())) throw new ToolError("NO_TOOL");
  if (tool.signature === "douyin" &&
      (!/^Authority=Developer ID Application: (?:Beijing )?ByteDance\b/im.test(info.output) ||
       !/^Identifier=com\.(?:bytedance|douyin)\.[\w.-]*(?:ide|devtools|microapp)[\w.-]*$/im.test(info.output))) {
    throw new ToolError("NO_TOOL");
  }
}
