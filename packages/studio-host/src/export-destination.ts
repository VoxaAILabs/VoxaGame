import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { isIgnoredSourceEntry } from "@pressmake/protocol";
import {
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPathSync,
  isOutsideRoot,
  renameWithWindowsRetry,
} from "@pressmake/core";

interface ExportDestinationIdentity {
  requested: string;
  ancestor: string;
  directory: BigIntStats;
  file: BigIntStats | undefined;
}

export interface ExportDestinationOptions {
  /** Set by StudioHost independently of any caller's narrower export grant. */
  canonicalWorkspaceDir?: string;
  /** Keep the selected output stable while the host verifies and packages the revision. */
  initialDestination?: ExportDestinationIdentity;
  authorizedRoot?: string;
  driveHelperPath?: string;
  signal?: AbortSignal;
}

function assertInside(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (!relative || isOutsideRoot(relative)) {
    throw new Error("Export path must stay inside the authorized export directory");
  }
}

// Native realpath resolves the actual spelling on case-insensitive volumes.
// Keep the missing suffix so even mkdir cannot add directories to source.
function prospectiveDestination(requested: string) {
  let ancestor = path.dirname(requested);
  for (;;) {
    try {
      const canonical = realpathSync.native(ancestor);
      return { ancestor: canonical, destination: path.join(canonical, path.relative(ancestor, requested)) };
    } catch (err) {
      const parent = path.dirname(ancestor);
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === ancestor) throw err;
      ancestor = parent;
    }
  }
}

function assertWorkspaceDestination(workspace: string, destination: string): void {
  const relative = path.relative(workspace, destination);
  if (isOutsideRoot(relative)) return;

  const parts = relative.toLowerCase().split(path.sep);
  const first = parts[0]!;
  for (const [i, part] of parts.entries()) {
    if (part.replace(/[. ]+$/, "") === ".pressmake" &&
        (parts[i + 1] !== "exports" || i + 2 >= parts.length)) {
      throw new Error("Exports inside .pressmake must stay in .pressmake/exports");
    }
  }
  if (first === ".pressmake") return;
  // Only root-specific exclusions are generated directories (dist, build, etc.).
  // Other ignored names include private files such as .git and OS metadata.
  if (parts.length < 2 || !isIgnoredSourceEntry(first, 0) || isIgnoredSourceEntry(first, 1)) {
    throw new Error("Cannot export into project source. Use .pressmake/exports or a path outside the project.");
  }
}

export async function checkExportDestination(
  outPath: string,
  opts?: ExportDestinationOptions,
): Promise<ExportDestinationIdentity> {
  const options = opts?.driveHelperPath ? { driveHelperPath: opts.driveHelperPath } : undefined;
  const requested = await assertLocalNonNetworkRootAsync(outPath, options);
  opts?.signal?.throwIfAborted();
  if (opts?.authorizedRoot) assertInside(path.resolve(opts.authorizedRoot), requested);
  assertNoSymlinkPathSync(requested, { leaf: "file", allowMissing: true });
  const { ancestor, destination } = prospectiveDestination(requested);
  if (opts?.canonicalWorkspaceDir) assertWorkspaceDestination(opts.canonicalWorkspaceDir, destination);
  return {
    requested,
    ancestor,
    directory: lstatSync(ancestor, { bigint: true }),
    file: lstatSync(requested, { bigint: true, throwIfNoEntry: false }),
  };
}

function sameDirectory(dir: string, expected: BigIntStats): boolean {
  const current = lstatSync(dir, { bigint: true });
  return current.isDirectory() && current.dev === expected.dev && current.ino === expected.ino;
}

function assertDestinationUnchanged(initial: ExportDestinationIdentity, requested: string): void {
  assertNoSymlinkPathSync(requested, { leaf: "file", allowMissing: true });
  if (initial.requested !== requested || !sameDirectory(initial.ancestor, initial.directory)) {
    throw new Error("Output directory changed during export");
  }
  const original = initial.file;
  const current = lstatSync(requested, { bigint: true, throwIfNoEntry: false });
  if (original?.dev !== current?.dev || original?.ino !== current?.ino || original?.size !== current?.size ||
      original?.ctimeNs !== current?.ctimeNs || original?.mtimeNs !== current?.mtimeNs) {
    throw new Error("Output file changed during export");
  }
}

export async function writeAtomicExportFile(
  outPath: string,
  data: Buffer,
  opts?: ExportDestinationOptions,
): Promise<string> {
  const checked = await checkExportDestination(outPath, opts);
  const { requested } = checked;
  const initial = opts?.initialDestination ?? checked;
  assertDestinationUnchanged(initial, requested);
  const requestedDir = path.dirname(requested);
  const root = opts?.authorizedRoot ? path.resolve(opts.authorizedRoot) : null;
  const workspace = opts?.canonicalWorkspaceDir;
  opts?.signal?.throwIfAborted();
  await mkdir(requestedDir, { recursive: true });
  assertDestinationUnchanged(initial, requested);
  const outDir = realpathSync.native(requestedDir);
  const dest = path.join(outDir, path.basename(requested));
  if (workspace) assertWorkspaceDestination(workspace, dest);
  const canonicalRoot = root ? realpathSync.native(root) : null;
  if (canonicalRoot) assertInside(canonicalRoot, dest);
  assertNoSymlinkPathSync(dest, { leaf: "file", allowMissing: true });

  const parent = lstatSync(outDir, { bigint: true });
  const tmpPath = path.join(outDir, `.pm-export-${randomUUID()}.tmp`);
  let temporary: { dev: bigint; ino: bigint } | undefined;
  const ownsTemporary = () => {
    const current = lstatSync(tmpPath, { bigint: true, throwIfNoEntry: false });
    return temporary && current?.isFile() && current.dev === temporary.dev && current.ino === temporary.ino;
  };
  try {
    opts?.signal?.throwIfAborted();
    const file = await open(tmpPath, "wx");
    try {
      temporary = await file.stat({ bigint: true });
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }

    await renameWithWindowsRetry(tmpPath, dest, opts?.signal, () => {
      assertDestinationUnchanged(initial, requested);
      assertNoSymlinkPathSync(dest, { leaf: "file", allowMissing: true });
      const currentDir = realpathSync.native(requestedDir);
      if (workspace) assertWorkspaceDestination(workspace, path.join(currentDir, path.basename(requested)));
      if (path.relative(outDir, currentDir) !== "" || !sameDirectory(outDir, parent) || !ownsTemporary()) {
        throw new Error("Output directory or temporary file changed during export");
      }
      if (root && canonicalRoot) {
        if (path.relative(canonicalRoot, realpathSync.native(root)) !== "") {
          throw new Error("Authorized export directory changed during export");
        }
        assertInside(canonicalRoot, dest);
      }
    });
  } catch (err) {
    try {
      assertNoSymlinkPathSync(outDir, { leaf: "directory" });
      if (sameDirectory(outDir, parent) && ownsTemporary()) await rm(tmpPath, { force: true });
    } catch {
      // The authorized parent disappeared or changed. Leave its replacement alone.
    }
    throw err;
  }
  return dest;
}
