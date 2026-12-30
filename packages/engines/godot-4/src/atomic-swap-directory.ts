import { randomUUID } from "node:crypto";
import { lstat, rename, rm } from "node:fs/promises";
import path from "node:path";

export interface AtomicSwapDirectoryOptions {
  renameImpl?: typeof rename;
  rmImpl?: typeof rm;
  signal?: AbortSignal;
}

const DARWIN_SYSTEM_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);

export async function assertNoSymlinkAncestors(targetPath: string): Promise<void> {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        if (!(process.platform === "darwin" && DARWIN_SYSTEM_ROOT_LINKS.has(cur))) {
          throw new Error(`Symlink ancestor forbidden: ${cur}`);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return;
    cur = parent;
  }
}

/**
 * Atomically publishes `stageDir` into `targetDir` on the same filesystem.
 * If `targetDir` already exists, moves it to a sibling backup first and rolls back on failure.
 */
export async function atomicSwapDirectory(
  stageDir: string,
  targetDir: string,
  opts: AtomicSwapDirectoryOptions = {},
): Promise<void> {
  const renameFn = opts.renameImpl ?? rename;
  const rmFn = opts.rmImpl ?? rm;
  const resolvedTarget = path.resolve(targetDir);
  const parent = path.dirname(resolvedTarget);
  const base = path.basename(resolvedTarget);
  const backupDir = path.join(parent, `.${base}.bak-${randomUUID()}`);

  const targetExists = await lstat(resolvedTarget).then(
    (st) => {
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink export target: ${resolvedTarget}`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Refusing to overwrite non-directory export target: ${resolvedTarget}`);
      }
      return true;
    },
    (err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    },
  );

  let movedExistingToBackup = false;
  try {
    opts.signal?.throwIfAborted();
    if (targetExists) {
      await renameFn(resolvedTarget, backupDir);
      movedExistingToBackup = true;
      opts.signal?.throwIfAborted();
    }
    // This rename commits the export. Later cancellation cannot undo a successful publication.
    await renameFn(stageDir, resolvedTarget);
  } catch (err) {
    if (movedExistingToBackup) {
      try {
        await renameFn(backupDir, resolvedTarget);
      } catch (rollbackError) {
        throw new AggregateError([err, rollbackError], `Export rollback failed. Previous build retained at ${backupDir}`);
      }
    }
    throw err;
  }

  if (movedExistingToBackup) {
    await rmFn(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}
