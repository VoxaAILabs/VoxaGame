import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Never create an inherited path or follow a caller-controlled link. macOS aliases /var and /tmp. */
export function healthyTempRoot(raw: string | undefined, privateOnly = false): string | undefined {
  const dir = raw?.trim();
  if (!dir || !path.isAbsolute(dir)) return;
  try {
    const canonical = realpathSync.native(dir);
    const expected = path.resolve(dir).replace(process.platform === "darwin" ? /^\/(var|tmp)(?=\/|$)/ : /^$/, "/private/$1");
    if (process.platform === "win32" ? canonical.toLowerCase() !== expected.toLowerCase() : canonical !== expected) return;
    const st = lstatSync(canonical);
    if (!st.isDirectory()) return;
    if (process.getuid) {
      const own = st.uid === process.getuid();
      const system = !privateOnly && st.uid === 0 && (st.mode & 0o1000) !== 0;
      if (!system && (!own || (st.mode & 0o022) !== 0 || (privateOnly && (st.mode & 0o077) !== 0))) return;
    }
    const probe = mkdtempSync(path.join(canonical, ".pm-write-"));
    rmdirSync(probe);
    return dir;
  } catch { return; }
}

/** The Darwin user temp is independent of inherited TMPDIR and HOME. */
export function darwinUserTempDir(privateOnly = false): string | undefined {
  if (process.platform !== "darwin") return;
  try {
    const dir = healthyTempRoot(execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
      encoding: "utf8", timeout: 2_000, env: {}, stdio: ["ignore", "pipe", "ignore"],
    }), privateOnly);
    return dir && realpathSync.native(dir);
  } catch { return; }
}

export function resolveHealthyTempDir(env: NodeJS.ProcessEnv = process.env,
  opts?: { privateFallbackDir?: string; preferPrivate?: boolean }): string {
  const inherited = new Set([env.TMPDIR, env.TEMP, env.TMP, os.tmpdir()]);
  const privateRoot = () => {
    const dir = opts?.privateFallbackDir?.trim() || path.join(os.homedir(), ".pressmake-tmp");
    if (!path.isAbsolute(dir)) return;
    try {
      if (![...inherited].some(p => p && path.resolve(p.trim()) === path.resolve(dir))) {
        mkdirSync(dir, { mode: 0o700 });
      }
    } catch { /* validate the existing directory or use another root */ }
    return healthyTempRoot(dir, true);
  };
  if (opts?.preferPrivate) {
    const root = privateRoot();
    if (root) return root;
  }
  for (const raw of inherited) {
    const healthy = healthyTempRoot(raw);
    if (healthy) return healthy;
  }
  const native = darwinUserTempDir();
  if (native) return native;
  const fallback = healthyTempRoot(process.platform === "win32" ? path.join(os.homedir(), "AppData", "Local", "Temp") : "/tmp")
    ?? privateRoot();
  if (!fallback) throw new Error("No writable Press Make temporary directory is available");
  return fallback;
}

/** Playwright/esbuild allocate in the launcher before they apply child env. */
export function ensureLauncherTempDir(): string {
  const root = resolveHealthyTempDir();
  Object.assign(process.env, { TMPDIR: root, TEMP: root, TMP: root });
  return root;
}

export async function createTempWorkspace(prefix: string) {
  if (!/^[a-z0-9._-]+$/i.test(prefix)) throw new Error("Invalid temporary workspace prefix");
  for (let attempt = 0; ; attempt++) {
    try {
      return await mkdtemp(path.join(realpathSync.native(resolveHealthyTempDir()), prefix));
    } catch (err) {
      if (attempt || !["ENOENT", "EACCES", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
  }
}
