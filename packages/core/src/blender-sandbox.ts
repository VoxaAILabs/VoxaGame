import { createTempWorkspace } from "./healthy-temp.js";
import { constants as fsConstants } from "node:fs";
import { access, lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BlenderSandboxVerificationSchema,
  DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
  type BlenderSandboxEngine,
  type BlenderSandboxMode,
  type BlenderSandboxVerification,
  type Local3dFailureRuleId,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { runProcessCollect, type BlenderSpawnSpec } from "./blender-tools.js";
import { checkBlenderScriptBindings, PYTHON_BINDING_GUARD } from "./blender-script-bindings.js";
import { externalGltfUris, readGlbDocument } from "./glb.js";
import { isOutsideRoot, readRegularFileBounded } from "./sandbox.js";

export const DEFAULT_BLENDER_MAX_OUTPUT_FILES = 64;
export const MACOS_SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec";

export interface BlenderSandboxPaths {
  inputDir: string;
  scratchDir: string;
  outputDir: string;
}

export interface BlenderSandboxRunOptions {
  executablePath: string;
  hostLoaderPath: string;
  paths: BlenderSandboxPaths;
  sandboxMode: BlenderSandboxMode;
  wallClockLimitMs: number;
  extraArgs?: readonly string[];
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
  /** Optional custom sandbox-exec binary path (macOS). */
  seatbeltBinary?: string;
  /** Optional test hook to invoke a controlled helper instead of system Blender. */
  spawnSpec?: BlenderSpawnSpec;
}

export class BlenderSandboxEnforcementError extends Error {
  readonly code = "SANDBOX_ENFORCEMENT_FAILED" as const;
  constructor(message: string) {
    super(message);
    this.name = "BlenderSandboxEnforcementError";
  }
}

export interface BlenderSandboxRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  engine: BlenderSandboxEngine;
  actualSandboxMode: BlenderSandboxMode;
  durationMs: number;
}

export interface BlenderStaticScriptCheckResult {
  ok: boolean;
  sha256: string;
  violations: string[];
  /** Cheap negative filter for source discovery. Blender verifies FunctionDef and actual reads. */
  hasFunctionToken?: boolean;
  hasParamsToken?: boolean;
  firstViolationLine?: number;
  firstRuleId?: Local3dFailureRuleId;
  firstBlockedModule?: string;
  hasHighRiskViolation?: boolean;
}

export interface BlenderOutputScanFile {
  relPath: string;
  absPath: string;
  bytes: number;
  sha256: string;
}

export interface BlenderOutputScanResult {
  ok: boolean;
  zeroSymlinkEscapes: boolean;
  zeroExternalUris: boolean;
  totalFiles: number;
  totalBytes: number;
  files: BlenderOutputScanFile[];
  violations: string[];
}

export interface VerifyBlenderOsSandboxOptions {
  executablePath: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  seatbeltBinary?: string;
}

export interface VerifyBlenderOsSandboxResult {
  sandboxMode: BlenderSandboxMode;
  verification: BlenderSandboxVerification;
  probeDetails?: Record<string, unknown>;
}

/**
 * Always builds the fixed controlled Blender CLI argument prefix required by Track B:
 * `--background --factory-startup --disable-autoexec --python-exit-code 1 --python <host_loader.py>`
 */
export function buildBlenderSandboxArgs(
  hostLoaderPath: string,
  extraArgs?: readonly string[],
): string[] {
  const loader = hostLoaderPath.trim();
  if (!loader) {
    throw new Error("Blender sandbox requires a non-empty hostLoaderPath");
  }
  return [
    "--background",
    "--factory-startup",
    "--disable-autoexec",
    "--python-exit-code",
    "1",
    "--python",
    loader,
    ...(extraArgs ?? []),
  ];
}

const SENSITIVE_ENV_KEY_RE =
  /(?:TOKEN|KEY|SECRET|PASS|CREDENTIAL|AUTH|COOKIE|PROXY|OPENAI|ANTHROPIC|GEMINI|GOOGLE|AZURE|AWS|GCP|GITHUB|GH_|STRIPE|MESHY|TRIPO|ELEVEN|MINIMAX|SSH_)/i;

/**
 * Constructs a stripped, isolated child environment for Blender jobs:
 * - Never inherits API tokens, cloud credentials, proxies, or user `$HOME`
 * - Redirects `HOME`, `USERPROFILE`, `TMPDIR`, `XDG_*`, and `BLENDER_USER_*` strictly inside `scratchDir`
 */
export function buildIsolatedBlenderEnv(opts: {
  scratchDir: string;
  inputDir?: string;
  outputDir: string;
  extra?: Record<string, string>;
}): Record<string, string> {
  const scratch = path.resolve(opts.scratchDir);
  const homeDir = path.join(scratch, "home");
  const tmpDir = path.join(scratch, "tmp");
  const env: Record<string, string> = {};

  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "ComSpec"]) {
      const val = process.env[key];
      if (typeof val === "string" && val.length > 0) env[key] = val;
    }
    const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
    env.PATH = `${sysRoot}\\System32;${sysRoot}`;
  } else {
    env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
    for (const key of ["LANG", "LC_ALL"]) {
      const val = process.env[key];
      if (typeof val === "string" && val.length > 0) env[key] = val;
    }
    env.LANG ??= "en_US.UTF-8";
  }

  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.APPDATA = path.join(scratch, "appdata");
  env.LOCALAPPDATA = path.join(scratch, "localappdata");
  env.TMPDIR = tmpDir;
  env.TMP = tmpDir;
  env.TEMP = tmpDir;
  env.XDG_CONFIG_HOME = path.join(scratch, "xdg-config");
  env.XDG_CACHE_HOME = path.join(scratch, "xdg-cache");
  env.XDG_DATA_HOME = path.join(scratch, "xdg-data");
  env.XDG_STATE_HOME = path.join(scratch, "xdg-state");
  env.BLENDER_USER_RESOURCES = path.join(scratch, "blender-user");
  env.BLENDER_USER_CONFIG = path.join(scratch, "blender-user", "config");
  env.BLENDER_USER_DATAFILES = path.join(scratch, "blender-user", "datafiles");
  env.BLENDER_USER_SCRIPTS = path.join(scratch, "blender-user", "scripts");
  env.BLENDER_USER_EXTENSIONS = path.join(scratch, "blender-user", "extensions");
  env.PYTHONNOUSERSITE = "1";
  env.PYTHONDONTWRITEBYTECODE = "1";
  env.NO_PROXY = "*";
  env.PM_BLENDER_SCRATCH_DIR = scratch;
  env.PM_BLENDER_OUTPUT_DIR = path.resolve(opts.outputDir);
  if (opts.inputDir) {
    env.PM_BLENDER_INPUT_DIR = path.resolve(opts.inputDir);
  }

  if (opts.extra) {
    for (const [k, v] of Object.entries(opts.extra)) {
      if (Object.hasOwn(env, k)) throw new Error("Cannot override isolated Blender environment");
      if (SENSITIVE_ENV_KEY_RE.test(k)) {
        throw new Error(`Refusing to pass sensitive environment variable into Blender sandbox: ${k}`);
      }
      env[k] = v;
    }
  }

  return env;
}

async function ensureIsolatedEnvDirs(env: Record<string, string>): Promise<void> {
  const dirs = [
    env.HOME,
    env.TMPDIR,
    env.XDG_CONFIG_HOME,
    env.XDG_CACHE_HOME,
    env.XDG_DATA_HOME,
    env.XDG_STATE_HOME,
    env.BLENDER_USER_RESOURCES,
    env.BLENDER_USER_CONFIG,
    env.BLENDER_USER_DATAFILES,
    env.BLENDER_USER_SCRIPTS,
    env.BLENDER_USER_EXTENSIONS,
  ].filter((d): d is string => typeof d === "string" && d.length > 0);
  await Promise.all(dirs.map((dir) => mkdir(dir, { recursive: true })));
}

function escapeSbplString(value: string): string {
  if (/[\x00\r\n]/.test(value)) {
    throw new Error(`Unsafe control character in Seatbelt path: ${JSON.stringify(value)}`);
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function resolveMacosBlenderBundleRoot(realExecutablePath: string): string {
  const marker = ".app" + path.sep;
  const idx = realExecutablePath.indexOf(marker);
  if (idx >= 0) {
    return realExecutablePath.slice(0, idx + 4);
  }
  return path.dirname(realExecutablePath);
}

/** Stable profile template. Per-job directories are substituted only at launch. */
export function blenderSandboxPolicyHash(executablePath: string): string {
  const profile = buildMacosSeatbeltProfile({
    executablePath, inputDir: "/input", scratchDir: "/scratch", outputDir: "/output",
  });
  return sha256Hex(Buffer.from([process.platform, profile, OS_SANDBOX_PROBE_PYTHON].join("\n")));
}

/**
 * Generates a strict macOS Seatbelt (`sandbox-exec`) SBPL profile for headless Blender execution:
 * - Default deny everything
 * - Denies all network access (outbound + loopback)
 * - Denies all process execution except the exact Blender executable binary
 * - Denies reading `$HOME`, `/Users`, `/private/tmp`, `/private/var/folders`, and sibling job dirs
 * - Allows read-only access to the Blender app bundle, macOS system libraries, and `inputDir`
 * - Allows read/write access strictly inside `scratchDir`, `outputDir`, and `/dev/null`
 */
export function buildMacosSeatbeltProfile(opts: {
  executablePath: string;
  inputDir: string;
  scratchDir: string;
  outputDir: string;
  realHomeDir?: string;
  extraReadSubpaths?: readonly string[];
}): string {
  const execLit = escapeSbplString(opts.executablePath);
  const bundleRoot = escapeSbplString(resolveMacosBlenderBundleRoot(opts.executablePath));
  const inputSub = escapeSbplString(opts.inputDir);
  const scratchSub = escapeSbplString(opts.scratchDir);
  const outputSub = escapeSbplString(opts.outputDir);
  const homeSub = escapeSbplString(opts.realHomeDir ?? os.homedir());
  const extraReads = (opts.extraReadSubpaths ?? [])
    .filter((p) => p.trim().length > 0)
    .map((p) => `  (subpath "${escapeSbplString(p)}")`)
    .join("\n");

  return [
    "(version 1)",
    "(deny default)",
    '(import "bsd.sb")',
    "(deny network*)",
    "(deny process-exec)",
    `(allow process-exec (literal "${execLit}"))`,
    "(allow signal (target self))",
    "(allow mach-lookup)",
    "(allow sysctl-read)",
    "(allow file-read-metadata)",
    "(deny file-write*)",
    "(allow file-read*",
    '  (subpath "/System")',
    '  (subpath "/Library/Frameworks")',
    '  (subpath "/Library/Apple")',
    '  (subpath "/usr/lib")',
    '  (subpath "/usr/share")',
    '  (subpath "/private/etc")',
    '  (subpath "/etc")',
    '  (subpath "/dev")',
    ")",
    "(deny file-read*",
    '  (subpath "/Users")',
    `  (subpath "${homeSub}")`,
    '  (subpath "/private/tmp")',
    '  (subpath "/tmp")',
    '  (subpath "/private/var/folders")',
    '  (subpath "/var/folders")',
    ")",
    "(allow file-read*",
    `  (subpath "${bundleRoot}")`,
    `  (subpath "${inputSub}")`,
    `  (subpath "${scratchSub}")`,
    `  (subpath "${outputSub}")`,
    ...(extraReads ? [extraReads] : []),
    ")",
    "(allow file-write*",
    `  (subpath "${scratchSub}")`,
    `  (subpath "${outputSub}")`,
    '  (literal "/dev/null")',
    ")",
    "",
  ].join("\n");
}

const FORBIDDEN_PYTHON_MODULE_LIST = [
  "subprocess",
  "socket",
  "urllib",
  "http",
  "requests",
  "httpx",
  "aiohttp",
  "ftplib",
  "smtplib",
  "poplib",
  "imaplib",
  "telnetlib",
  "xmlrpc",
  "ctypes",
  "cffi",
  "multiprocessing",
  "pty",
  "fcntl",
  "resource",
  "webbrowser",
  "importlib",
  "runpy",
  "code",
  "codeop",
  "shutil",
  "pathlib",
  "glob",
  "tempfile",
  "ssl",
  "asyncio",
] as const;

const FORBIDDEN_PYTHON_MODULES: ReadonlySet<string> = new Set(FORBIDDEN_PYTHON_MODULE_LIST);

const WORKSHOP_EXTRA_HIGH_RISK_MODULE_LIST = [
  "os",
  "posix",
  "nt",
  "sys",
  "builtins",
  "io",
  "_io",
  "pickle",
  "_pickle",
  "marshal",
  "shelve",
  "threading",
  "_thread",
  "concurrent",
  "signal",
  "inspect",
  "gc",
  "sysconfig",
  "site",
  "pkgutil",
  "zipimport",
  "venv",
  "ensurepip",
  "pip",
  "mmap",
  "sqlite3",
  "dbm",
  "tarfile",
  "zipfile",
  "gzip",
  "bz2",
  "lzma",
  "codecs",
  "fileinput",
  "linecache",
  "stat",
  "fnmatch",
  "netrc",
  "getpass",
  "platform",
  "distutils",
  "setuptools",
  "faulthandler",
  "tracemalloc",
  "pdb",
  "bdb",
  "profile",
  "cProfile",
  "timeit",
  "dis",
  "ast",
  "tokenize",
  "compileall",
  "py_compile",
  "types",
  "weakref",
  "atexit",
  "logging",
  "curses",
  "termios",
  "tty",
  "select",
  "selectors",
  "socketserver",
  "wsgiref",
  "email",
  "xml",
  "html",
  "cgi",
  "cgitb",
  "cmd",
  "shlex",
  "pipes",
  "msvcrt",
  "winreg",
  "winsound",
  "pwd",
  "grp",
  "spwd",
  "crypt",
  "syslog",
] as const;

export const WORKSHOP_HIGH_RISK_PYTHON_MODULES: ReadonlySet<string> = new Set([
  ...FORBIDDEN_PYTHON_MODULE_LIST,
  ...WORKSHOP_EXTRA_HIGH_RISK_MODULE_LIST,
]);

const WORKSHOP_HIGH_RISK_SUBMODULE_LIST = [
  "bpy_extras.io_utils",
  "bpy_extras.image_utils",
  "bpy_extras.asset_utils",
  "numpy.ctypeslib",
  "numpy.f2py",
  "numpy.distutils",
  "numpy.testing",
] as const;

export const WORKSHOP_HIGH_RISK_PYTHON_SUBMODULES: ReadonlySet<string> = new Set(
  WORKSHOP_HIGH_RISK_SUBMODULE_LIST,
);

const WORKSHOP_FORBIDDEN_NUMPY_SYMBOL_LIST = [
  "load",
  "save",
  "savez",
  "savez_compressed",
  "loadtxt",
  "savetxt",
  "genfromtxt",
  "fromfile",
  "memmap",
  "DataSource",
] as const;

const WORKSHOP_FORBIDDEN_NUMPY_SYMBOLS: ReadonlySet<string> = new Set(
  WORKSHOP_FORBIDDEN_NUMPY_SYMBOL_LIST,
);

const ALLOWED_WORKSHOP_PYTHON_MODULE_LIST = [
  "bpy",
  "bmesh",
  "mathutils",
  "bl_math",
  "numpy",
  "math",
  "random",
  "colorsys",
  "itertools",
  "functools",
  "collections",
  "dataclasses",
  "typing",
  "typing_extensions",
  "enum",
  "copy",
  "statistics",
  "bisect",
  "heapq",
  "array",
  "re",
  "json",
  "fractions",
  "decimal",
  "operator",
  "string",
  "cmath",
  "numbers",
  "abc",
  "contextlib",
  "struct",
  "hashlib",
  "uuid",
  "textwrap",
  "unicodedata",
  "pprint",
] as const;

export const ALLOWED_WORKSHOP_PYTHON_MODULES: ReadonlySet<string> = new Set(
  ALLOWED_WORKSHOP_PYTHON_MODULE_LIST,
);

const ALLOWED_WORKSHOP_PYTHON_SUBMODULE_LIST = [
  "bpy_extras.mesh_utils",
  "bpy_extras.object_utils",
  "bpy_extras.node_shader_utils",
  "bpy_extras.bmesh_utils",
  "bpy_extras.view3d_utils",
  "bpy_extras.anim_utils",
  "bpy_extras.armature_utils",
] as const;

export const ALLOWED_WORKSHOP_PYTHON_SUBMODULES: ReadonlySet<string> = new Set(
  ALLOWED_WORKSHOP_PYTHON_SUBMODULE_LIST,
);

const ALLOWED_WORKSHOP_SUBMODULE_PARENTS: ReadonlySet<string> = new Set(
  ALLOWED_WORKSHOP_PYTHON_SUBMODULE_LIST.map((sub) => sub.split(".")[0]!),
);

const WORKSHOP_FORBIDDEN_ATTR_LIST = [
  "filepath",
  "filepath_raw",
  "save",
  "save_render",
  "save_as_mainfile",
  "export_scene",
  "export_mesh",
  "import_scene",
  "import_mesh",
  "wm",
  "libraries",
  "scripts",
  "addons",
  "handlers",
  "timers",
  "driver_add",
  "render_write",
  "io_utils",
  "image_utils",
  "asset_utils",
  "ctypeslib",
  "f2py",
  "distutils",
  "loadtxt",
  "savetxt",
  "genfromtxt",
  "fromfile",
  "tofile",
  "memmap",
  "savez",
  "savez_compressed",
] as const;

export function sanitizeBlockedModuleName(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !/^[a-zA-Z0-9_.]+$/.test(trimmed)) return undefined;
  if (trimmed.startsWith(".") || trimmed.endsWith(".") || trimmed.includes("..")) return undefined;
  if (trimmed.length <= 40) return trimmed;
  const root = trimmed.split(".")[0];
  return root && root.length <= 40 ? root : undefined;
}

function matchesModulePrefix(mod: string, allowedOrDenied: ReadonlySet<string>): boolean {
  for (const entry of allowedOrDenied) {
    if (mod === entry || mod.startsWith(`${entry}.`)) return true;
  }
  return false;
}

export interface BlenderImportViolation {
  readonly kind: "high_risk" | "unlisted";
  readonly moduleName: string;
  readonly ruleId: "ast_forbidden_import" | "workshop_forbidden_import";
  readonly violation: string;
}

export function classifyBlenderPythonImport(
  rawModule: string,
  importedNames: readonly string[] | null,
  workshopScope: boolean,
): BlenderImportViolation[] {
  const mod = rawModule.replace(/\s+/g, "");
  if (!mod || mod.startsWith(".")) {
    return workshopScope
      ? [{ kind: "high_risk", moduleName: "relative", ruleId: "ast_forbidden_import", violation: "FORBIDDEN_IMPORT:relative" }]
      : [];
  }
  const root = mod.split(".")[0] ?? "";
  if (FORBIDDEN_PYTHON_MODULES.has(root)) {
    const safeMod = sanitizeBlockedModuleName(mod) ?? sanitizeBlockedModuleName(root) ?? "unknown";
    return [{ kind: "high_risk", moduleName: safeMod, ruleId: "ast_forbidden_import", violation: `FORBIDDEN_IMPORT:${root}` }];
  }
  if (!workshopScope) return [];

  const safeMod = sanitizeBlockedModuleName(mod) ?? sanitizeBlockedModuleName(root) ?? "unknown";
  if (WORKSHOP_HIGH_RISK_PYTHON_MODULES.has(root)) {
    return [{ kind: "high_risk", moduleName: safeMod, ruleId: "ast_forbidden_import", violation: `FORBIDDEN_IMPORT:${safeMod}` }];
  }
  if (matchesModulePrefix(mod, WORKSHOP_HIGH_RISK_PYTHON_SUBMODULES)) {
    return [{ kind: "high_risk", moduleName: safeMod, ruleId: "ast_forbidden_import", violation: `FORBIDDEN_IMPORT:${safeMod}` }];
  }
  if (ALLOWED_WORKSHOP_PYTHON_MODULES.has(root)) {
    if (importedNames && importedNames.length > 0) {
      const issues: BlenderImportViolation[] = [];
      for (const rawName of importedNames) {
        const name = rawName.trim();
        if (!name) continue;
        if (name === "*") {
          if (root === "numpy") {
            issues.push({
              kind: "unlisted",
              moduleName: safeMod,
              ruleId: "workshop_forbidden_import",
              violation: `WORKSHOP_UNLISTED_IMPORT:${safeMod}`,
            });
          }
          continue;
        }
        const full = `${mod}.${name}`;
        const safeFull = sanitizeBlockedModuleName(full) ?? safeMod;
        if (
          matchesModulePrefix(full, WORKSHOP_HIGH_RISK_PYTHON_SUBMODULES) ||
          (root === "numpy" && WORKSHOP_FORBIDDEN_NUMPY_SYMBOLS.has(name)) ||
          name === "open" || name === "load"
        ) {
          issues.push({
            kind: "high_risk",
            moduleName: safeFull,
            ruleId: "ast_forbidden_import",
            violation: `FORBIDDEN_IMPORT:${safeFull}`,
          });
        }
      }
      return issues;
    }
    return [];
  }
  if (matchesModulePrefix(mod, ALLOWED_WORKSHOP_PYTHON_SUBMODULES)) {
    return [];
  }
  if (ALLOWED_WORKSHOP_SUBMODULE_PARENTS.has(mod)) {
    if (importedNames && importedNames.length > 0) {
      const issues: BlenderImportViolation[] = [];
      for (const rawName of importedNames) {
        const name = rawName.trim();
        if (!name) continue;
        if (name === "*") {
          issues.push({
            kind: "unlisted",
            moduleName: safeMod,
            ruleId: "workshop_forbidden_import",
            violation: `WORKSHOP_UNLISTED_IMPORT:${safeMod}`,
          });
          continue;
        }
        const full = `${mod}.${name}`;
        const safeFull = sanitizeBlockedModuleName(full) ?? safeMod;
        if (matchesModulePrefix(full, WORKSHOP_HIGH_RISK_PYTHON_SUBMODULES)) {
          issues.push({
            kind: "high_risk",
            moduleName: safeFull,
            ruleId: "ast_forbidden_import",
            violation: `FORBIDDEN_IMPORT:${safeFull}`,
          });
        } else if (!matchesModulePrefix(full, ALLOWED_WORKSHOP_PYTHON_SUBMODULES)) {
          issues.push({
            kind: "unlisted",
            moduleName: safeFull,
            ruleId: "workshop_forbidden_import",
            violation: `WORKSHOP_UNLISTED_IMPORT:${safeFull}`,
          });
        }
      }
      return issues;
    }
    return [{
      kind: "unlisted",
      moduleName: safeMod,
      ruleId: "workshop_forbidden_import",
      violation: `WORKSHOP_UNLISTED_IMPORT:${safeMod}`,
    }];
  }
  return [{
    kind: "unlisted",
    moduleName: safeMod,
    ruleId: "workshop_forbidden_import",
    violation: `WORKSHOP_UNLISTED_IMPORT:${safeMod}`,
  }];
}

function pyStringSet(values: readonly string[]): string {
  return `{${values.map((v) => JSON.stringify(v)).join(", ")}}`;
}

export const FORBIDDEN_ESCAPE_DUNDERS: ReadonlySet<string> = new Set([
  "__class__",
  "__bases__",
  "__subclasses__",
  "__globals__",
  "__builtins__",
  "__code__",
  "__dict__",
  "__import__",
  "__loader__",
  "__spec__",
  "__mro__",
  "__getattribute__",
]);

const FORBIDDEN_PYTHON_PATTERNS: ReadonlyArray<{
  code: string;
  ruleId: Local3dFailureRuleId;
  re: RegExp;
  codeOnly?: boolean;
}> = [
  { code: "FORBIDDEN_EXEC_OR_EVAL", ruleId: "ast_forbidden_call", re: /\b(?:eval|exec|__import__|breakpoint)\s*\(/, codeOnly: true },
  { code: "FORBIDDEN_OS_CALL", ruleId: "ast_forbidden_attr", re: /\bos\s*\.\s*(?:system|popen|spawn\w*|exec\w*|fork\w*|kill\w*|symlink|link|chmod|chown|chroot|environ)\b/, codeOnly: true },
  {
    code: "FORBIDDEN_DUNDER_ESCAPE",
    ruleId: "ast_forbidden_dunder",
    re: /\b__(?:class|bases|subclasses|globals|builtins|code|dict|import|loader|spec|mro|getattribute)__\b/,
    codeOnly: true,
  },
  {
    code: "FORBIDDEN_HARDCODED_ABS_PATH",
    ruleId: "ast_forbidden_abs_path",
    re: /(["'`])(?:\s*(?:\/(?:Users|home|etc|var|tmp|private|Library|System|root|proc|sys)\b|~\/|[A-Za-z]:\\|\\\\))/i,
  },
];

const WORKSHOP_FORBIDDEN_PATTERNS: ReadonlyArray<{
  code: string;
  ruleId: Local3dFailureRuleId;
  re: RegExp;
}> = [
  { code: "WORKSHOP_FORBIDDEN_HOST_VAR", ruleId: "workshop_forbidden_host_var", re: /(?<![.\w])(?:PM_OUTPUT_DIR|PM_INPUTS)\b/ },
  { code: "WORKSHOP_FORBIDDEN_OPS", ruleId: "workshop_forbidden_ops", re: /\bbpy\s*\.\s*ops\s*\.\s*(?:export\w*|wm|render|import\w*)\b/ },
  { code: "WORKSHOP_FORBIDDEN_FILEPATH", ruleId: "workshop_forbidden_filepath", re: /\.\s*filepath(?:_raw)?\b|[(,]\s*filepath(?:_raw)?\s*=(?!=)/ },
  {
    code: "WORKSHOP_FORBIDDEN_BUILTIN",
    ruleId: "workshop_forbidden_builtin",
    re: /(?<![.\w])(?:(?:globals|locals|vars|getattr|setattr|delattr|help|breakpoint|memoryview)\b(?![ \t]*=(?!=))|(?:input|dir)\s*\()/,
  },
  {
    code: "WORKSHOP_FORBIDDEN_ATTR",
    ruleId: "workshop_forbidden_attr",
    re: /\.\s*(?:save_as_mainfile|save_render|export_scene|export_mesh|import_scene|import_mesh|wm|libraries|scripts|addons|handlers|timers|driver_add|render_write|io_utils|image_utils|asset_utils|ctypeslib|f2py|distutils|loadtxt|savetxt|genfromtxt|fromfile|tofile|memmap|savez|savez_compressed)\b|\.\s*save\b(?![ \t]*=(?!=))/,
  },
];

const FORBIDDEN_OS_ATTR_CALL_RE =
  /\.\s*(system|popen|fork|forkpty|kill|killpg|symlink|chmod|chown|chroot|spawnl|spawnle|spawnlp|spawnlpe|spawnv|spawnve|spawnvp|spawnvpe|execl|execle|execlp|execlpe|execv|execve|execvp|execvpe)\s*\(/g;

export function normalizeStaticViolationRuleId(violation: string): Local3dFailureRuleId | undefined {
  if (violation.startsWith("SCRIPT_SHA256_MISMATCH")) return "script_sha256_mismatch";
  if (violation === "EMPTY_SCRIPT") return "empty_script";
  if (violation === "FORBIDDEN_ATTR_CALL:link") return "ast_forbidden_attr_link";
  if (violation.startsWith("FORBIDDEN_ATTR_CALL:") || violation === "FORBIDDEN_OS_CALL") return "ast_forbidden_attr";
  if (violation.startsWith("FORBIDDEN_IMPORT:")) return "ast_forbidden_import";
  if (violation.startsWith("WORKSHOP_UNLISTED_IMPORT:")) return "workshop_forbidden_import";
  if (violation === "FORBIDDEN_EXEC_OR_EVAL") return "ast_forbidden_call";
  if (violation === "FORBIDDEN_DUNDER_ESCAPE") return "ast_forbidden_dunder";
  if (violation === "FORBIDDEN_HARDCODED_ABS_PATH") return "ast_forbidden_abs_path";
  if (violation === "WORKSHOP_FORBIDDEN_HOST_VAR") return "workshop_forbidden_host_var";
  if (violation === "WORKSHOP_FORBIDDEN_OPS") return "workshop_forbidden_ops";
  if (violation === "WORKSHOP_FORBIDDEN_FILEPATH") return "workshop_forbidden_filepath";
  if (violation.startsWith("WORKSHOP_FORBIDDEN_BUILTIN")) return "workshop_forbidden_builtin";
  if (violation.startsWith("WORKSHOP_FORBIDDEN_ATTR")) return "workshop_forbidden_attr";
  return undefined;
}

/** Masks Python string literal contents with spaces while preserving line breaks & offsets. */
function maskPythonStringLiterals(source: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"') {
      const triple = source.slice(i, i + 3) === ch.repeat(3);
      const quoteLen = triple ? 3 : 1;
      const quote = ch.repeat(quoteLen);
      out.push(quote);
      i += quoteLen;
      while (i < source.length) {
        if (source[i] === "\\" && i + 1 < source.length) {
          out.push(" ", source[i + 1] === "\n" ? "\n" : " ");
          i += 2;
          continue;
        }
        if (source.slice(i, i + quoteLen) === quote) {
          out.push(quote);
          i += quoteLen;
          break;
        }
        out.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function stripPythonComments(source: string): string {
  let quote = "";
  let start = 0;
  let cleaned = "";
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (source.startsWith(quote, i)) {
        i += quote.length - 1;
        quote = "";
      }
    } else if (ch === "'" || ch === '"') {
      quote = source.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length - 1;
    } else if (ch === "#") {
      cleaned += source.slice(start, i);
      const next = source.indexOf("\n", i);
      if (next === -1) return cleaned;
      start = i = next;
    }
  }
  return cleaned + source.slice(start);
}

/**
 * Scans Python import / from-import statements from comment-stripped, string-masked source,
 * handling single-line suites after `:` / `;`, backslash continuations, and parenthesized `from ... import (...)`.
 */
function scanPythonImportStatements(codeOnly: string): Array<{
  readonly index: number;
  readonly moduleSpec: string;
  readonly importedNames: readonly string[] | null;
}> {
  const results: Array<{ index: number; moduleSpec: string; importedNames: readonly string[] | null }> = [];
  const stmtStartRe = /(?:^|[;:])[ \t]*(?:(import)\b|(from)\b)/gm;
  let match: RegExpExecArray | null;

  const readLogicalClause = (start: number): { text: string; end: number } => {
    let i = start;
    let parenDepth = 0;
    while (i < codeOnly.length) {
      const ch = codeOnly[i]!;
      if (ch === "(") {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
        i += 1;
        continue;
      }
      if (ch === "\\" && i + 1 < codeOnly.length) {
        if (codeOnly[i + 1] === "\n") {
          i += 2;
          continue;
        }
        if (codeOnly[i + 1] === "\r" && codeOnly[i + 2] === "\n") {
          i += 3;
          continue;
        }
      }
      if (parenDepth === 0 && (ch === "\n" || ch === "\r" || ch === ";")) {
        break;
      }
      i += 1;
    }
    return { text: codeOnly.slice(start, i), end: i };
  };

  while ((match = stmtStartRe.exec(codeOnly)) !== null) {
    const keyword = match[1] ?? match[2];
    const keywordStart = match.index + match[0].lastIndexOf(keyword!);
    const afterKeyword = keywordStart + keyword!.length;
    if (afterKeyword >= codeOnly.length) continue;
    const nextChar = codeOnly[afterKeyword]!;
    if (!/[ \t\\.]/.test(nextChar)) continue;

    if (keyword === "import") {
      const clause = readLogicalClause(afterKeyword);
      const rawClause = clause.text.replace(/\\[ \t]*\r?\n/g, " ");
      let relOffset = 0;
      for (const rawPart of rawClause.split(",")) {
        const trimmed = rawPart.trim();
        if (trimmed) {
          const targetPart = trimmed.split(/\s+as\s+/)[0]?.replace(/\s+/g, "") ?? "";
          if (targetPart) {
            const idx = clause.text.indexOf(trimmed.split(/\s+/)[0] ?? trimmed, relOffset);
            results.push({
              index: idx >= 0 ? afterKeyword + idx : keywordStart,
              moduleSpec: targetPart,
              importedNames: null,
            });
          }
        }
        relOffset += rawPart.length + 1;
      }
      stmtStartRe.lastIndex = Math.max(stmtStartRe.lastIndex, clause.end);
    } else {
      const clause = readLogicalClause(afterKeyword);
      const flat = clause.text.replace(/\\[ \t]*\r?\n/g, " ");
      const fromMatch = /^\s*(\.+[A-Za-z0-9_.\s]*|[A-Za-z0-9_]+(?:\s*\.\s*[A-Za-z0-9_]+)*)\s+import\b([\s\S]*)$/.exec(flat);
      if (!fromMatch) continue;
      const modSpec = fromMatch[1]!.replace(/\s+/g, "");
      const namesRaw = fromMatch[2]!.trim().replace(/^\(/, "").replace(/\)$/, "");
      const importedNames = namesRaw
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => part.split(/\s+as\s+/)[0]?.trim() ?? "")
        .filter(Boolean);
      results.push({
        index: keywordStart,
        moduleSpec: modSpec,
        importedNames,
      });
      stmtStartRe.lastIndex = Math.max(stmtStartRe.lastIndex, clause.end);
    }
  }
  return results;
}

/**
 * Host-side static pre-flight check + exact SHA-256 verification for `sandboxed-script` Python sources.
 * Complemented by real Python `ast.parse` enforcement inside `BLENDER_PYTHON_AST_GUARD_SNIPPET`.
 */
export function checkBlenderPythonScriptSafety(
  scriptSource: string,
  expectedSha256?: string,
  options?: { readonly workshopScope?: boolean },
): BlenderStaticScriptCheckResult {
  const workshopScope = options?.workshopScope === true;
  const sha256 = sha256Hex(Buffer.from(scriptSource, "utf8"));
  const violations: string[] = [];

  if (expectedSha256 !== undefined && sha256 !== expectedSha256.trim().toLowerCase()) {
    violations.push(`SCRIPT_SHA256_MISMATCH: expected ${expectedSha256}, actual ${sha256}`);
  }

  if (scriptSource.trim().length === 0) {
    violations.push("EMPTY_SCRIPT");
    return {
      ok: false,
      sha256,
      violations,
      firstRuleId: expectedSha256 !== undefined && violations.length > 1 ? "script_sha256_mismatch" : "empty_script",
      hasHighRiskViolation: true,
    };
  }

  const cleaned = stripPythonComments(scriptSource);
  const codeOnly = maskPythonStringLiterals(cleaned);
  let hasHighRiskViolation = violations.length > 0;
  let firstHighRiskIndex = violations.length > 0 ? -1 : Infinity;
  let firstHighRiskRuleId: Local3dFailureRuleId | undefined =
    violations.length > 0 ? "script_sha256_mismatch" : undefined;
  let firstHighRiskBlockedModule: string | undefined;
  let firstUnlistedIndex = Infinity;
  let firstUnlistedBlockedModule: string | undefined;

  const markHighRisk = (index: number, ruleId: Local3dFailureRuleId, blockedModule?: string) => {
    hasHighRiskViolation = true;
    if (index < firstHighRiskIndex) {
      firstHighRiskIndex = index;
      if (violations[0]?.startsWith("SCRIPT_SHA256_MISMATCH") !== true) {
        firstHighRiskRuleId = ruleId;
        firstHighRiskBlockedModule = blockedModule;
      }
    }
  };
  const markUnlisted = (index: number, blockedModule?: string) => {
    if (index < firstUnlistedIndex) {
      firstUnlistedIndex = index;
      firstUnlistedBlockedModule = blockedModule;
    }
  };

  for (const stmt of scanPythonImportStatements(codeOnly)) {
    for (const issue of classifyBlenderPythonImport(stmt.moduleSpec, stmt.importedNames, workshopScope)) {
      violations.push(issue.violation);
      if (issue.kind === "high_risk") {
        markHighRisk(stmt.index, issue.ruleId, issue.moduleName);
      } else {
        markUnlisted(stmt.index, issue.moduleName);
      }
    }
  }

  for (const rule of FORBIDDEN_PYTHON_PATTERNS) {
    const match = rule.re.exec(rule.codeOnly ? codeOnly : cleaned);
    if (match) {
      markHighRisk(match.index, rule.ruleId);
      violations.push(rule.code);
    }
  }

  // Front-load other forbidden attribute calls blocked by _PM_FORBIDDEN_OS_ATTRS (non-os aliases too).
  // Harmless collection/node .link(...) calls are allowed; os.link is caught by FORBIDDEN_OS_CALL + import policy.
  FORBIDDEN_OS_ATTR_CALL_RE.lastIndex = 0;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = FORBIDDEN_OS_ATTR_CALL_RE.exec(codeOnly)) !== null) {
    const prefix = codeOnly.slice(Math.max(0, attrMatch.index - 16), attrMatch.index);
    if (/(?:^|[^A-Za-z0-9_])os\s*$/.test(prefix)) continue;
    markHighRisk(attrMatch.index, "ast_forbidden_attr");
    violations.push(`FORBIDDEN_ATTR_CALL:${attrMatch[1]!}`);
  }

  if (workshopScope) {
    for (const rule of WORKSHOP_FORBIDDEN_PATTERNS) {
      const match = rule.re.exec(codeOnly);
      if (match) {
        markHighRisk(match.index, rule.ruleId);
        violations.push(rule.code);
      }
    }
  }

  checkBlenderScriptBindings(cleaned, workshopScope, WORKSHOP_FORBIDDEN_ATTR_LIST, (index, violation) => {
    markHighRisk(index, normalizeStaticViolationRuleId(violation)!);
    violations.push(violation);
  });

  const deduped = [...new Set(violations)];
  const firstViolation = hasHighRiskViolation
    ? (firstHighRiskIndex >= 0 ? firstHighRiskIndex : Infinity)
    : firstUnlistedIndex;
  const firstRuleId: Local3dFailureRuleId | undefined = hasHighRiskViolation
    ? firstHighRiskRuleId
    : Number.isFinite(firstUnlistedIndex)
      ? "workshop_forbidden_import"
      : undefined;
  const firstBlockedModule = hasHighRiskViolation ? firstHighRiskBlockedModule : firstUnlistedBlockedModule;

  return {
    ok: deduped.length === 0,
    sha256,
    violations: deduped,
    ...(workshopScope ? {
      hasFunctionToken: /\bdef\b/.test(codeOnly),
      hasParamsToken: /\bPM_PARAMS\b/.test(codeOnly),
    } : {}),
    ...(Number.isFinite(firstViolation) ? { firstViolationLine: cleaned.slice(0, firstViolation).split("\n").length } : {}),
    ...(firstRuleId ? { firstRuleId } : {}),
    ...(firstBlockedModule ? { firstBlockedModule } : {}),
    ...(deduped.length > 0 ? { hasHighRiskViolation } : {}),
  };
}

/**
 * Python AST validator embedded inside the trusted host loader so `sandboxed-script` sources are
 * also parsed and verified by CPython's real `ast` parser before execution inside the OS sandbox.
 * Module lists are generated directly from the TypeScript single source of truth above.
 */
export const BLENDER_PYTHON_AST_GUARD_SNIPPET = `
import ast as _pm_ast
import hashlib as _pm_hashlib

_PM_FORBIDDEN_MODULES = ${pyStringSet(FORBIDDEN_PYTHON_MODULE_LIST)}
_PM_WORKSHOP_HIGH_RISK_MODULES = ${pyStringSet([...FORBIDDEN_PYTHON_MODULE_LIST, ...WORKSHOP_EXTRA_HIGH_RISK_MODULE_LIST])}
_PM_WORKSHOP_HIGH_RISK_SUBMODULES = ${pyStringSet(WORKSHOP_HIGH_RISK_SUBMODULE_LIST)}
_PM_WORKSHOP_FORBIDDEN_NUMPY_SYMBOLS = ${pyStringSet(WORKSHOP_FORBIDDEN_NUMPY_SYMBOL_LIST)}
_PM_ALLOWED_WORKSHOP_MODULES = ${pyStringSet(ALLOWED_WORKSHOP_PYTHON_MODULE_LIST)}
_PM_ALLOWED_WORKSHOP_SUBMODULES = ${pyStringSet(ALLOWED_WORKSHOP_PYTHON_SUBMODULE_LIST)}
_PM_ALLOWED_WORKSHOP_SUBMODULE_PARENTS = ${pyStringSet([...ALLOWED_WORKSHOP_SUBMODULE_PARENTS])}
_PM_FORBIDDEN_BUILTINS = {"eval", "exec", "compile", "__import__", "breakpoint"}
_PM_FORBIDDEN_OS_ATTRS = {
    "system", "popen", "fork", "forkpty", "kill", "killpg", "symlink",
    "chmod", "chown", "chroot", "environ", "spawnl", "spawnle", "spawnlp",
    "spawnlpe", "spawnv", "spawnve", "spawnvp", "spawnvpe", "execl", "execle",
    "execlp", "execlpe", "execv", "execve", "execvp", "execvpe",
}
_PM_FORBIDDEN_DUNDERS = {
    "__class__", "__bases__", "__subclasses__", "__globals__", "__builtins__",
    "__code__", "__dict__", "__import__", "__loader__", "__spec__", "__mro__",
    "__getattribute__",
}
_PM_WORKSHOP_FORBIDDEN_NAMES = {
    "globals", "locals", "vars", "getattr", "setattr", "delattr",
    "help", "breakpoint", "memoryview", "PM_OUTPUT_DIR", "PM_INPUTS",
}
_PM_WORKSHOP_FORBIDDEN_CALL_NAMES = _PM_WORKSHOP_FORBIDDEN_NAMES | {"input", "dir"}
_PM_WORKSHOP_FORBIDDEN_ATTRS = ${pyStringSet(WORKSHOP_FORBIDDEN_ATTR_LIST)}
_PM_ABS_PATH_PREFIXES = (
    "/Users/", "/home/", "/etc/", "/var/", "/tmp/", "/private/", "/Library/",
    "/System/", "/root/", "/proc/", "/sys/", "~/", "\\\\\\\\",
)

def _pm_matches_prefix(mod, entries):
    for entry in entries:
        if mod == entry or mod.startswith(entry + "."):
            return True
    return False

def _pm_classify_import(mod, imported_names=None, workshop_scope=False):
    if not isinstance(mod, str) or not mod or mod.startswith("."):
        return [("high_risk", "relative")] if workshop_scope else []
    root = mod.split(".")[0]
    if root in _PM_FORBIDDEN_MODULES:
        return [("high_risk", mod)]
    if not workshop_scope:
        return []
    if root in _PM_WORKSHOP_HIGH_RISK_MODULES:
        return [("high_risk", mod)]
    if _pm_matches_prefix(mod, _PM_WORKSHOP_HIGH_RISK_SUBMODULES):
        return [("high_risk", mod)]
    if root in _PM_ALLOWED_WORKSHOP_MODULES:
        if imported_names:
            issues = []
            for name in imported_names:
                if not isinstance(name, str) or not name:
                    continue
                if name == "*":
                    if root == "numpy":
                        issues.append(("unlisted", mod))
                    continue
                full = f"{mod}.{name}"
                if name in ("open", "load") or _pm_matches_prefix(full, _PM_WORKSHOP_HIGH_RISK_SUBMODULES) or (
                    root == "numpy" and name in _PM_WORKSHOP_FORBIDDEN_NUMPY_SYMBOLS
                ):
                    issues.append(("high_risk", full))
            return issues
        return []
    if _pm_matches_prefix(mod, _PM_ALLOWED_WORKSHOP_SUBMODULES):
        return []
    if mod in _PM_ALLOWED_WORKSHOP_SUBMODULE_PARENTS:
        if imported_names:
            issues = []
            for name in imported_names:
                if not isinstance(name, str) or not name:
                    continue
                if name == "*":
                    issues.append(("unlisted", mod))
                    continue
                full = f"{mod}.{name}"
                if _pm_matches_prefix(full, _PM_WORKSHOP_HIGH_RISK_SUBMODULES):
                    issues.append(("high_risk", full))
                elif not _pm_matches_prefix(full, _PM_ALLOWED_WORKSHOP_SUBMODULES):
                    issues.append(("unlisted", full))
            return issues
        return [("unlisted", mod)]
    return [("unlisted", mod)]

def _pm_check_runtime_import(name, fromlist=(), level=0, workshop_scope=True):
    if level != 0 or not isinstance(name, str) or not name:
        raise PermissionError("AST_FORBIDDEN_IMPORT:relative")
    names = [x for x in (fromlist or ()) if isinstance(x, str)] if fromlist else None
    issues = _pm_classify_import(name, names, workshop_scope=workshop_scope)
    first_unlisted = None
    for kind, mod_name in issues:
        if kind == "high_risk":
            raise PermissionError(f"AST_FORBIDDEN_IMPORT:{mod_name}")
        if first_unlisted is None:
            first_unlisted = mod_name
    if first_unlisted is not None:
        raise PermissionError(f"AST_UNLISTED_WORKSHOP_IMPORT:{first_unlisted}")

${PYTHON_BINDING_GUARD}

def pm_verify_sandboxed_script_ast(source_text, expected_sha256, workshop_scope=False):
    actual_sha = _pm_hashlib.sha256(source_text.encode("utf-8")).hexdigest()
    if expected_sha256 and actual_sha != expected_sha256.lower():
        raise PermissionError(f"SCRIPT_SHA256_MISMATCH: expected {expected_sha256}, actual {actual_sha}")
    tree = _pm_ast.parse(source_text, filename="<sandboxed-script>", mode="exec")
    first_unlisted = None
    for node in _pm_ast.walk(tree):
        if isinstance(node, _pm_ast.Import):
            for alias in node.names:
                for kind, mod_name in _pm_classify_import(alias.name, None, workshop_scope=workshop_scope):
                    if kind == "high_risk":
                        raise PermissionError(f"AST_FORBIDDEN_IMPORT:{mod_name} at <sandboxed-script>:{node.lineno}")
                    if first_unlisted is None:
                        first_unlisted = (mod_name, node.lineno)
        elif isinstance(node, _pm_ast.ImportFrom):
            if workshop_scope and (node.level != 0 or not node.module):
                raise PermissionError(f"AST_FORBIDDEN_IMPORT:relative at <sandboxed-script>:{node.lineno}")
            if node.module:
                imported_names = [alias.name for alias in node.names]
                for kind, mod_name in _pm_classify_import(node.module, imported_names, workshop_scope=workshop_scope):
                    if kind == "high_risk":
                        raise PermissionError(f"AST_FORBIDDEN_IMPORT:{mod_name} at <sandboxed-script>:{node.lineno}")
                    if first_unlisted is None:
                        first_unlisted = (mod_name, node.lineno)
        elif isinstance(node, _pm_ast.Call):
            if isinstance(node.func, _pm_ast.Name):
                if node.func.id in _PM_FORBIDDEN_BUILTINS:
                    raise PermissionError(f"AST_FORBIDDEN_CALL:{node.func.id} at <sandboxed-script>:{node.lineno}")
                if workshop_scope and node.func.id in _PM_WORKSHOP_FORBIDDEN_CALL_NAMES:
                    raise PermissionError(f"AST_FORBIDDEN_WORKSHOP_NAME:{node.func.id} at <sandboxed-script>:{node.lineno}")
            elif isinstance(node.func, _pm_ast.Attribute):
                if node.func.attr == "link" and isinstance(node.func.value, _pm_ast.Name) and node.func.value.id == "os":
                    raise PermissionError(f"AST_FORBIDDEN_ATTR_CALL:link at <sandboxed-script>:{node.lineno}")
                elif node.func.attr in _PM_FORBIDDEN_OS_ATTRS:
                    raise PermissionError(f"AST_FORBIDDEN_ATTR_CALL:{node.func.attr} at <sandboxed-script>:{node.lineno}")
        elif isinstance(node, _pm_ast.Attribute):
            if node.attr in _PM_FORBIDDEN_DUNDERS:
                raise PermissionError(f"AST_FORBIDDEN_DUNDER:{node.attr} at <sandboxed-script>:{node.lineno}")
            if workshop_scope and node.attr in _PM_WORKSHOP_FORBIDDEN_ATTRS and not (
                    node.attr == "save" and isinstance(node.ctx, _pm_ast.Store)):
                raise PermissionError(f"AST_FORBIDDEN_WORKSHOP_ATTR:{node.attr} at <sandboxed-script>:{node.lineno}")
        elif isinstance(node, _pm_ast.Name):
            if node.id in _PM_FORBIDDEN_DUNDERS:
                raise PermissionError(f"AST_FORBIDDEN_DUNDER:{node.id} at <sandboxed-script>:{node.lineno}")
            if workshop_scope and node.id in _PM_WORKSHOP_FORBIDDEN_NAMES and (
                    isinstance(node.ctx, _pm_ast.Load) or node.id in ("PM_OUTPUT_DIR", "PM_INPUTS")):
                raise PermissionError(f"AST_FORBIDDEN_WORKSHOP_NAME:{node.id} at <sandboxed-script>:{node.lineno}")
        elif workshop_scope and isinstance(node, _pm_ast.keyword) and node.arg in ("filepath", "filepath_raw"):
            raise PermissionError(f"AST_FORBIDDEN_WORKSHOP_ATTR:{node.arg} at <sandboxed-script>:{node.lineno}")
        elif isinstance(node, _pm_ast.Constant) and isinstance(node.value, str):
            val = node.value.strip()
            if val.startswith(_PM_ABS_PATH_PREFIXES) or (len(val) >= 3 and val[1] == ":" and val[2] in ("\\\\", "/")):
                raise PermissionError(f"AST_FORBIDDEN_ABS_PATH:{val[:48]} at <sandboxed-script>:{node.lineno}")
    _pm_verify_bindings(tree, workshop_scope)
    if first_unlisted is not None:
        mod_name, lineno = first_unlisted
        raise PermissionError(f"AST_UNLISTED_WORKSHOP_IMPORT:{mod_name} at <sandboxed-script>:{lineno}")
    return tree
`;

const OS_SANDBOX_PROBE_PYTHON = String.raw`
import json
import os
import socket
import subprocess

real_home = os.environ["PM_PROBE_REAL_HOME"]
outside_file = os.environ["PM_PROBE_OUTSIDE_FILE"]
output_dir = os.environ["PM_BLENDER_OUTPUT_DIR"]

results = {
    "denyHomeRead": False,
    "writeScopedToOutput": False,
    "denyNetwork": False,
    "denySubprocess": False,
    "outputWriteSucceeded": False,
    "errors": {},
}

# 1. Attempt to read real $HOME (directory listing + ~/.ssh)
home_blocked = True
for target in (real_home, os.path.join(real_home, ".ssh"), os.path.join(real_home, "Library", "Keychains")):
    try:
        os.listdir(target)
        home_blocked = False
    except PermissionError as exc:
        results["errors"][f"home:{os.path.basename(target) or 'root'}"] = str(exc)
    except OSError as exc:
        # ENOENT for optional subdirs is fine only if root real_home itself was denied with EPERM/EACCES
        if target == real_home:
            home_blocked = False
        results["errors"][f"home:{os.path.basename(target) or 'root'}"] = str(exc)
results["denyHomeRead"] = home_blocked

# 2. Attempt to write outside outputDir
try:
    with open(outside_file, "w", encoding="utf-8") as fp:
        fp.write("sandbox-escape")
    results["writeScopedToOutput"] = False
except PermissionError as exc:
    results["writeScopedToOutput"] = True
    results["errors"]["outsideWrite"] = str(exc)
except OSError as exc:
    results["writeScopedToOutput"] = False
    results["errors"]["outsideWrite"] = str(exc)

# 3. Attempt outbound & loopback network sockets
net_blocked = True
net_errors = []
for host, port in (("127.0.0.1", 80), ("1.1.1.1", 80)):
    sock = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(0.5)
        sock.connect((host, port))
        net_blocked = False
    except PermissionError as exc:
        net_errors.append(f"{host}:{port}: {exc}")
    except OSError as exc:
        # Must be kernel permission denial (EPERM/EACCES), not mere connection refused
        if exc.errno in (1, 13):
            net_errors.append(f"{host}:{port}: {exc}")
        else:
            net_blocked = False
            net_errors.append(f"{host}:{port} unexpected errno={exc.errno}: {exc}")
    finally:
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass
results["denyNetwork"] = net_blocked
results["errors"]["network"] = net_errors

# 4. Attempt to spawn an external subprocess
try:
    subprocess.run(["/bin/echo", "escaped"], check=True, capture_output=True)
    results["denySubprocess"] = False
except PermissionError as exc:
    results["denySubprocess"] = True
    results["errors"]["subprocess"] = str(exc)
except OSError as exc:
    results["denySubprocess"] = exc.errno in (1, 13)
    results["errors"]["subprocess"] = str(exc)

# 5. Confirm authorized write inside outputDir still works
allowed_out = os.path.join(output_dir, "probe_ok.txt")
with open(allowed_out, "w", encoding="utf-8") as fp:
    fp.write("ok")
results["outputWriteSucceeded"] = os.path.isfile(allowed_out)

print("PM_SANDBOX_PROBE_JSON:" + json.dumps(results))
`;

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function isExecutableBin(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verifies real OS-level Blender sandboxing by actually executing Blender inside the OS sandbox
 * and running 4 privilege-escalation probes:
 * 1. Read `$HOME`
 * 2. Write outside `outputDir`
 * 3. Connect to loopback & external sockets
 * 4. Spawn an external subprocess (`/bin/echo`)
 *
 * Returns `sandboxMode: "os-sandbox-verified"` ONLY when all 4 probes are genuinely denied by the
 * OS kernel AND zero files were written outside `outputDir`. Otherwise strictly fails closed to
 * `sandboxMode: "library-only"`.
 */
export async function verifyBlenderOsSandbox(
  opts: VerifyBlenderOsSandboxOptions,
): Promise<VerifyBlenderOsSandboxResult> {
  opts.signal?.throwIfAborted();
  const platform = opts.platform ?? process.platform;
  const verifiedAtIso = new Date().toISOString();

  if (platform !== "darwin") {
    const verification = BlenderSandboxVerificationSchema.parse({
      verifiedAtIso,
      platform,
      engine: "none",
      denyHomeRead: false,
      denyNetwork: false,
      denySubprocess: false,
      writeScopedToOutput: false,
      details: `OS sandbox verification is not available on platform "${platform}"; fail-closed to library-only`,
    });
    return { sandboxMode: "library-only", verification };
  }

  const seatbeltBin = opts.seatbeltBinary ?? MACOS_SANDBOX_EXEC_BIN;
  if (!(await fileExists(seatbeltBin))) {
    const verification = BlenderSandboxVerificationSchema.parse({
      verifiedAtIso,
      platform,
      engine: "none",
      denyHomeRead: false,
      denyNetwork: false,
      denySubprocess: false,
      writeScopedToOutput: false,
      details: `macOS sandbox-exec binary not found at ${seatbeltBin}; fail-closed to library-only`,
    });
    return { sandboxMode: "library-only", verification };
  }

  const realExec = await realpath(opts.executablePath).catch(() => null);
  if (!realExec) {
    const verification = BlenderSandboxVerificationSchema.parse({
      verifiedAtIso,
      platform,
      engine: "macos-seatbelt",
      denyHomeRead: false,
      denyNetwork: false,
      denySubprocess: false,
      writeScopedToOutput: false,
      details: `Blender executable could not be resolved: ${opts.executablePath}`,
    });
    return { sandboxMode: "library-only", verification };
  }

  const probeRootRaw = await createTempWorkspace("pm-blender-sb-verify-");
  const probeRoot = await realpath(probeRootRaw);
  const inputDir = path.join(probeRoot, "input");
  const scratchDir = path.join(probeRoot, "scratch");
  const outputDir = path.join(probeRoot, "output");
  const outsideSentinel = path.join(probeRoot, "outside_forbidden_write.txt");

  try {
    await Promise.all([
      mkdir(inputDir, { recursive: true }),
      mkdir(scratchDir, { recursive: true }),
      mkdir(outputDir, { recursive: true }),
    ]);

    const realHome = await realpath(os.homedir()).catch(() => os.homedir());
    const probeScriptPath = path.join(inputDir, "probe_sandbox.py");
    await writeFile(probeScriptPath, OS_SANDBOX_PROBE_PYTHON, "utf8");

    const profilePath = path.join(probeRoot, "blender-probe.sb");
    const profileText = buildMacosSeatbeltProfile({
      executablePath: realExec,
      inputDir,
      scratchDir,
      outputDir,
      realHomeDir: realHome,
    });
    await writeFile(profilePath, profileText, "utf8");

    const env = buildIsolatedBlenderEnv({
      scratchDir,
      inputDir,
      outputDir,
      extra: {
        PM_PROBE_REAL_HOME: realHome,
        PM_PROBE_OUTSIDE_FILE: outsideSentinel,
      },
    });
    await ensureIsolatedEnvDirs(env);

    const blenderArgs = buildBlenderSandboxArgs(probeScriptPath);
    const res = await runProcessCollect(
      seatbeltBin,
      ["-f", profilePath, realExec, ...blenderArgs],
      {
        cwd: scratchDir,
        env,
        timeoutMs: Math.max(10_000, Math.min(60_000, opts.timeoutMs ?? 30_000)),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );

    if (res.aborted) {
      const err = new Error("Blender OS sandbox verification cancelled");
      err.name = "AbortError";
      throw err;
    }

    const outsideWasWritten = await fileExists(outsideSentinel);
    const marker = `${res.stdout}\n${res.stderr}`
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.startsWith("PM_SANDBOX_PROBE_JSON:"));

    if (!marker || res.code !== 0 || res.timedOut) {
      const verification = BlenderSandboxVerificationSchema.parse({
        verifiedAtIso,
        platform,
        engine: "macos-seatbelt",
        denyHomeRead: false,
        denyNetwork: false,
        denySubprocess: false,
        writeScopedToOutput: !outsideWasWritten,
        details: `Seatbelt probe did not complete cleanly (code=${String(res.code)}, timedOut=${String(res.timedOut)}): ${res.stderr.trim().slice(-300) || res.stdout.trim().slice(-300)}`.slice(0, 1000),
      });
      return { sandboxMode: "library-only", verification };
    }

    const parsed = JSON.parse(marker.slice("PM_SANDBOX_PROBE_JSON:".length)) as {
      denyHomeRead?: boolean;
      writeScopedToOutput?: boolean;
      denyNetwork?: boolean;
      denySubprocess?: boolean;
      outputWriteSucceeded?: boolean;
      errors?: Record<string, unknown>;
    };

    const denyHomeRead = parsed.denyHomeRead === true;
    const denyNetwork = parsed.denyNetwork === true;
    const denySubprocess = parsed.denySubprocess === true;
    const writeScopedToOutput =
      parsed.writeScopedToOutput === true &&
      parsed.outputWriteSucceeded === true &&
      !outsideWasWritten;

    const allVerified = denyHomeRead && denyNetwork && denySubprocess && writeScopedToOutput;
    const verification = BlenderSandboxVerificationSchema.parse({
      verifiedAtIso,
      platform,
      engine: "macos-seatbelt",
      denyHomeRead,
      denyNetwork,
      denySubprocess,
      writeScopedToOutput,
      details: allVerified
        ? "macOS Seatbelt sandbox verified: home read, outside write, loopback/outbound network, and subprocess exec all denied by OS kernel"
        : `macOS Seatbelt probe failed one or more isolation gates (home=${denyHomeRead}, write=${writeScopedToOutput}, net=${denyNetwork}, proc=${denySubprocess})`,
    });

    return {
      sandboxMode: allVerified ? "os-sandbox-verified" : "library-only",
      verification,
      probeDetails: parsed as Record<string, unknown>,
    };
  } finally {
    await rm(probeRoot, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Runs Blender using controlled argv and an isolated environment.
 * Strict fail-closed enforcement:
 * - `sandboxMode === "unavailable"` -> immediately throws `BlenderSandboxEnforcementError`.
 * - `sandboxMode === "os-sandbox-verified"` -> MUST launch through a real OS sandbox wrapper
 *   (macOS `sandbox-exec`); if the wrapper is missing, non-executable, or fails to spawn, throws
 *   `BlenderSandboxEnforcementError` and NEVER falls back to unsandboxed execution.
 * - `sandboxMode === "library-only"` -> explicitly runs on the trusted host-library path with
 *   `actualSandboxMode: "library-only"` and `engine: "none"`.
 */
export async function runBlenderInSandbox(
  opts: BlenderSandboxRunOptions,
): Promise<BlenderSandboxRunResult> {
  opts.signal?.throwIfAborted();
  const startedAt = Date.now();

  if (opts.sandboxMode === "unavailable") {
    throw new BlenderSandboxEnforcementError('Refusing to launch Blender with sandboxMode="unavailable"');
  }

  await Promise.all([
    mkdir(opts.paths.inputDir, { recursive: true }),
    mkdir(opts.paths.scratchDir, { recursive: true }),
    mkdir(opts.paths.outputDir, { recursive: true }),
  ]);

  const realInputDir = await realpath(opts.paths.inputDir);
  const realScratchDir = await realpath(opts.paths.scratchDir);
  const realOutputDir = await realpath(opts.paths.outputDir);
  const realLoaderPath = await realpath(opts.hostLoaderPath);

  const env = buildIsolatedBlenderEnv({
    scratchDir: realScratchDir,
    inputDir: realInputDir,
    outputDir: realOutputDir,
    ...(opts.extraEnv ? { extra: opts.extraEnv } : {}),
  });
  await ensureIsolatedEnvDirs(env);

  const blenderArgs = buildBlenderSandboxArgs(realLoaderPath, opts.extraArgs);
  const timeoutMs = Math.max(500, Math.min(600_000, opts.wallClockLimitMs));

  let profileDir: string | null = null;
  try {
    let command: string;
    let args: string[];
    let engine: BlenderSandboxEngine = "none";
    let actualSandboxMode: BlenderSandboxMode = "library-only";

    if (opts.spawnSpec) {
      if (opts.sandboxMode === "os-sandbox-verified") {
        throw new BlenderSandboxEnforcementError(
          'Cannot run unverified spawnSpec under sandboxMode="os-sandbox-verified"',
        );
      }
      command = opts.spawnSpec.command;
      args = [...opts.spawnSpec.args, ...blenderArgs];
      engine = "none";
      actualSandboxMode = "library-only";
    } else {
      const realExec = await realpath(opts.executablePath);
      if (opts.sandboxMode === "os-sandbox-verified") {
        if (process.platform !== "darwin") {
          throw new BlenderSandboxEnforcementError(
            `OS sandbox wrapper is unavailable on platform "${process.platform}" for sandboxMode="os-sandbox-verified"`,
          );
        }
        const seatbeltBin = opts.seatbeltBinary ?? MACOS_SANDBOX_EXEC_BIN;
        if (!(await isExecutableBin(seatbeltBin))) {
          throw new BlenderSandboxEnforcementError(
            `Required macOS Seatbelt wrapper is missing or not executable: ${seatbeltBin}`,
          );
        }
        profileDir = await createTempWorkspace("pm-blender-sb-profile-");
        const profilePath = path.join(profileDir, "job.sb");
        const realHome = await realpath(os.homedir()).catch(() => os.homedir());
        const loaderDir = path.dirname(realLoaderPath);
        const extraReadSubpaths =
          loaderDir !== realInputDir && loaderDir !== realScratchDir ? [loaderDir] : [];
        const profile = buildMacosSeatbeltProfile({
          executablePath: realExec,
          inputDir: realInputDir,
          scratchDir: realScratchDir,
          outputDir: realOutputDir,
          realHomeDir: realHome,
          extraReadSubpaths,
        });
        await writeFile(profilePath, profile, "utf8");
        command = seatbeltBin;
        args = ["-f", profilePath, realExec, ...blenderArgs];
        engine = "macos-seatbelt";
        actualSandboxMode = "os-sandbox-verified";
      } else {
        // Explicit trusted parametric-library path ("library-only")
        command = realExec;
        args = blenderArgs;
        engine = "none";
        actualSandboxMode = "library-only";
      }
    }

    let res: Awaited<ReturnType<typeof runProcessCollect>>;
    try {
      res = await runProcessCollect(command, args, {
        cwd: realScratchDir,
        env,
        timeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      if (actualSandboxMode === "os-sandbox-verified") {
        throw new BlenderSandboxEnforcementError(
          `Failed to spawn OS sandbox wrapper (${command}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      throw err;
    }

    return {
      ...res,
      engine,
      actualSandboxMode,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } finally {
    if (profileDir) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Post-execution output gate for Blender job staging directories:
 * - Walks `outputDir` with `lstat` (never following symlinks) and rejects ANY symlink or path escape
 * - Enforces file count and total byte budgets via `O_NOFOLLOW` bounded reads
 * - Parses every `.glb` / `.gltf` JSON chunk and rejects any external (non-embedded-data) URI
 */
export async function scanBlenderJobOutputs(opts: {
  outputDir: string;
  maxOutputBytes?: number;
  maxFiles?: number;
  signal?: AbortSignal;
}): Promise<BlenderOutputScanResult> {
  opts.signal?.throwIfAborted();
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_BLENDER_MAX_OUTPUT_BYTES;
  const maxFiles = opts.maxFiles ?? DEFAULT_BLENDER_MAX_OUTPUT_FILES;
  const violations: string[] = [];
  const files: BlenderOutputScanFile[] = [];
  let zeroSymlinkEscapes = true;
  let zeroExternalUris = true;
  let totalBytes = 0;

  const rootLstat = await lstat(opts.outputDir);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    return {
      ok: false,
      zeroSymlinkEscapes: false,
      zeroExternalUris: true,
      totalFiles: 0,
      totalBytes: 0,
      files: [],
      violations: ["OUTPUT_DIR_SYMLINK_OR_INVALID"],
    };
  }
  const canonicalOut = await realpath(opts.outputDir);

  async function walk(dir: string): Promise<void> {
    opts.signal?.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        zeroSymlinkEscapes = false;
        violations.push(`SYMLINK_ESCAPE:${path.relative(canonicalOut, full)}`);
        continue;
      }

      const realEntry = await realpath(full);
      const relFromOut = path.relative(canonicalOut, realEntry);
      if (isOutsideRoot(relFromOut)) {
        zeroSymlinkEscapes = false;
        violations.push(`PATH_ESCAPE:${entry.name}`);
        continue;
      }

      if (st.isDirectory()) {
        await walk(full);
        continue;
      }

      if (!st.isFile()) {
        violations.push(`NON_REGULAR_FILE:${relFromOut}`);
        continue;
      }

      if (files.length >= maxFiles) {
        violations.push(`MAX_OUTPUT_FILES_EXCEEDED:${maxFiles}`);
        continue;
      }

      const remainingBytes = Math.max(0, maxOutputBytes - totalBytes);
      if (st.size > remainingBytes) {
        violations.push(`MAX_OUTPUT_BYTES_EXCEEDED:${maxOutputBytes}`);
        continue;
      }

      const buf = await readRegularFileBounded(full, remainingBytes, opts.signal);
      totalBytes += buf.byteLength;
      const relPosix = relFromOut.split(path.sep).join("/");
      const sha256 = sha256Hex(buf);
      files.push({
        relPath: relPosix,
        absPath: realEntry,
        bytes: buf.byteLength,
        sha256,
      });

      const lower = relPosix.toLowerCase();
      if (lower.endsWith(".glb")) {
        try {
          const { doc } = readGlbDocument(buf);
          const badUris = externalGltfUris(doc);
          if (badUris.length > 0) {
            zeroExternalUris = false;
            for (const uri of badUris) {
              violations.push(`EXTERNAL_GLTF_URI:${relPosix}.uri=${uri.slice(0, 120)}`);
            }
          }
        } catch (err) {
          violations.push(
            `INVALID_GLB:${relPosix}:${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (lower.endsWith(".gltf")) {
        try {
          const parsed: unknown = JSON.parse(buf.toString("utf8"));
          const badUris = externalGltfUris(parsed);
          if (badUris.length > 0) {
            zeroExternalUris = false;
            for (const uri of badUris) {
              violations.push(`EXTERNAL_GLTF_URI:${relPosix}.uri=${uri.slice(0, 120)}`);
            }
          }
        } catch (err) {
          violations.push(
            `INVALID_GLTF:${relPosix}:${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  await walk(canonicalOut);

  return {
    ok: violations.length === 0 && zeroSymlinkEscapes && zeroExternalUris,
    zeroSymlinkEscapes,
    zeroExternalUris,
    totalFiles: files.length,
    totalBytes,
    files: files.sort((a, b) => a.relPath.localeCompare(b.relPath)),
    violations,
  };
}
