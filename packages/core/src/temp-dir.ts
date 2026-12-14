import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function probeWritableTempDir(raw: string | undefined): string | undefined {
  const dir = raw?.trim();
  if (!dir || !path.isAbsolute(dir)) return undefined;
  const probe = path.join(dir, `.pressmake-tmp-test-${randomUUID()}`);
  try {
    if (!statSync(dir).isDirectory()) return undefined;
    const fd = openSync(probe, "wx", 0o600);
    try {
      closeSync(fd);
    } finally {
      unlinkSync(probe);
    }
    return dir;
  } catch {
    return undefined;
  }
}

export interface ResolveVerifiedTempDirOptions {
  privateFallbackDir?: string;
}

/**
 * Resolves a verified, existing, writable temporary directory.
 * Checks `env.TMPDIR`, `env.TEMP`, `env.TMP`, and `os.tmpdir()` in priority order,
 * automatically falling back to OS-managed temp directories (`DARWIN_USER_TEMP_DIR`,
 * `/tmp`, `/var/tmp`, Windows user/system Temp) and finally a private writable
 * directory (`~/.pressmake-tmp`) when inherited temp variables point to a deleted
 * or unwritable directory.
 */
export function resolveVerifiedTempDir(
  env: NodeJS.ProcessEnv = process.env,
  opts?: ResolveVerifiedTempDirOptions,
): string {
  for (const raw of new Set([env.TMPDIR, env.TEMP, env.TMP, os.tmpdir()])) {
    const healthy = probeWritableTempDir(raw);
    if (healthy) return healthy;
  }
  if (process.platform === "darwin") {
    try {
      const darwinTmp = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
        timeout: 2_000,
      });
      const healthy = probeWritableTempDir(darwinTmp);
      if (healthy) return healthy;
    } catch {
      // Fall through to POSIX /tmp fallback below.
    }
  }
  const platformFallbacks =
    process.platform === "win32"
      ? [
          path.join(os.homedir(), "AppData", "Local", "Temp"),
          path.join(env.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows", "Temp"),
        ]
      : ["/tmp", "/var/tmp"];
  for (const fallback of platformFallbacks) {
    const healthyFallback = probeWritableTempDir(fallback);
    if (healthyFallback) return healthyFallback;
  }

  const privateDir = opts?.privateFallbackDir?.trim() || path.join(os.homedir(), ".pressmake-tmp");
  if (path.isAbsolute(privateDir)) {
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    const healthyPrivate = probeWritableTempDir(privateDir);
    if (healthyPrivate) return healthyPrivate;
  }
  throw new Error("No writable Press Make temporary directory is available");
}

/**
 * Self-heals `TMPDIR`, `TEMP`, and `TMP` on the target env object (defaults to `process.env`)
 * whenever they are missing, non-existent, or unwritable, returning the verified temp directory.
 */
export function sanitizeProcessTempEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts?: ResolveVerifiedTempDirOptions,
): string {
  const verified = resolveVerifiedTempDir(env, opts);
  env.TMPDIR = verified;
  env.TEMP = verified;
  env.TMP = verified;
  return verified;
}
