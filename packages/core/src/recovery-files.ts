import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, readdir, rmdir } from "node:fs/promises";
import path from "node:path";
import { runBoundedParallel } from "@pressmake/protocol/node";
import { recoveryStat } from "./recovery-links.js";
import { assertNoSymlinkPath, renameWithWindowsRetry, SandboxViolationError } from "./sandbox.js";
import { moveSlotExclusive } from "./slot-move.js";

// An editor can keep writing through a descriptor opened before rename, even
// after the last digest check. Keep that inode until the user retires it.
// Bound admission, never evict by age, digest equality or number of later saves.
const limits = {
  workspace: { count: 4096, bytes: 1024 ** 3, directory: "previous-workspaces" },
  config: { count: 16384, bytes: 128 * 1024 ** 2, directory: "previous-configs" },
};

type HistoryKind = keyof typeof limits;
const archiveName = /^\d+-\d+-[a-f0-9-]{36}-(restore-[a-zA-Z0-9]{6})(?:-(\d+-\d+))?$/;

function fileId(entry: BigIntStats) {
  return `${entry.dev}-${entry.ino}`;
}

async function listHistory(ownerDir: string, kind: HistoryKind) {
  const dir = path.join(ownerDir, limits[kind].directory);
  await assertNoSymlinkPath(dir, { leaf: "directory", allowMissing: true });
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return runBoundedParallel(names.sort(), 8, async name => {
    const archive = kind === "workspace" ? archiveName.exec(name) : null;
    const original = archive?.[2];
    // The name proves admission for ordinary history. A single-file scaffold
    // can already have that name before any admitted material reaches it.
    const scan = original ? await scanRecoveryTree(path.join(dir, name), original) : undefined;
    return { name, charged: !scan || scan.foundOriginal, transaction: archive?.[1], scan };
  });
}

async function scanRecoveryTree(root: string, original?: string) {
  const scan = {
    foundOriginal: false, logicalBytes: 0, allocatedBytes: 0, files: 0, incompletePaths: [] as string[],
    rootError: undefined as unknown,
  };
  const pending = [root];
  while (pending.length) {
    const file = pending.pop()!;
    try {
      const entry = await lstat(file, { bigint: true });
      if (entry.isFile()) {
        if (original && fileId(entry) === original) scan.foundOriginal = true;
        scan.files++;
        scan.logicalBytes += Number(entry.size);
        scan.allocatedBytes += Number(entry.blocks) * 512;
      } else if (entry.isDirectory()) {
        await assertNoSymlinkPath(file, { leaf: "directory" });
        for (const name of await readdir(file)) pending.push(path.join(file, name));
      } else scan.incompletePaths.push(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (!(error instanceof SandboxViolationError) &&
          !["EACCES", "EPERM", "EBUSY", "EIO", "ENOENT", "ENOTDIR"].includes(code ?? "")) throw error;
      if (file === root && code !== "ENOENT") scan.rootError = error;
      scan.incompletePaths.push(file);
    }
  }
  scan.incompletePaths.sort();
  return scan;
}

function recoveryPathsFrom(root: string, files: string[]) {
  return files.map(file => path.relative(root, file).split(path.sep).join("/"));
}

export class HistoryCapacityError extends Error {
  readonly code = "HISTORY_CAPACITY";
  constructor(readonly kind: HistoryKind, readonly requiredBytes: number, readonly remainingBytes: number,
    readonly remainingEntries: number, directory: string) {
    super(`Previous files storage is full. Need 1 entry and ${requiredBytes} bytes, ` +
      `${remainingEntries} entries and ${remainingBytes} bytes available. ` +
      `Close editors and move reviewed versions out of ${directory} before retrying.`);
  }
}

function summarizeHistory(kind: HistoryKind, entries: Awaited<ReturnType<typeof listHistory>>, relativeTo: string) {
  const limit = limits[kind];
  const names = entries.filter(entry => entry.charged).map(entry => entry.name);
  const incompletePaths = recoveryPathsFrom(relativeTo, entries.flatMap(entry => entry.scan?.incompletePaths ?? []));
  let admittedBytes = 0;
  for (const name of names) {
    const match = /^(\d+)-/.exec(name);
    if (match) admittedBytes += Number(match[1]);
  }
  const remainingEntries = Math.max(0, limit.count - names.length);
  const remainingBytes = Number.isSafeInteger(admittedBytes) ? Math.max(0, limit.bytes - admittedBytes) : 0;
  return {
    kind, directory: limit.directory, count: names.length, admittedBytes,
    maxCount: limit.count, maxBytes: limit.bytes, remainingEntries, remainingBytes,
    full: remainingEntries === 0 || remainingBytes < 4096,
    // Informational only. Admission always uses the actual displacement.
    nearLimit: remainingEntries <= limit.count / 10 || remainingBytes <= limit.bytes / 10,
    ...(incompletePaths.length ? { incompletePaths } : {}),
  };
}

export async function historyCapacity(ownerDir: string, kind: HistoryKind) {
  const entries = await listHistory(ownerDir, kind);
  // Read-only reporting can show partial results. Admission still needs access
  // to the archive itself, even when later unrelated descendants are unreadable.
  for (const { scan } of entries) {
    if (scan?.rootError) throw scan.rootError;
  }
  return summarizeHistory(kind, entries, ownerDir);
}

async function projectHistory(workspaceDir: string) {
  const meta = path.join(workspaceDir, ".pressmake");
  return Promise.all(([
    ["workspace", meta],
    ["config", path.join(meta, "creator-session")],
  ] as const).map(async ([kind, owner]) => ({ kind, entries: await listHistory(owner, kind) })));
}

export async function projectHistoryCapacity(workspaceDir: string) {
  return (await projectHistory(workspaceDir)).map(({ kind, entries }) => summarizeHistory(kind, entries, workspaceDir));
}

export async function checkHistoryCapacity(ownerDir: string, kind: HistoryKind, bytes: number) {
  const space = await historyCapacity(ownerDir, kind);
  const charge = Math.max(4096, bytes);
  if (space.full || !Number.isSafeInteger(charge) || charge > space.remainingBytes) {
    throw new HistoryCapacityError(kind, charge, space.remainingBytes, space.remainingEntries, path.join(ownerDir, space.directory));
  }
  return charge;
}

/** Called under the workspace lock, before displacing any user data.
 * Charges are the logical sizes at admission. Subsequent external writes can
 * change physical usage. Keep the charge in the name so no mutable index or
 * directory-wide rehash is required during publication or crash recovery.
 */
export async function previousFileDestination(
  ownerDir: string, kind: HistoryKind, bytes: number,
): Promise<string> {
  const limit = limits[kind];
  const dir = path.join(ownerDir, limit.directory);
  await assertNoSymlinkPath(ownerDir, { leaf: "directory", allowMissing: true });
  const charge = await checkHistoryCapacity(ownerDir, kind, bytes);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(dir, { leaf: "directory" });
  return path.join(dir, `${charge}-${Date.now()}-${randomUUID()}${kind === "config" ? ".json" : ""}`);
}

// Only remove empty directories whose identities were recorded by this call.
async function removeArchiveScaffold(dirs: Map<string, string>) {
  for (const [dir, identity] of [...dirs].reverse()) {
    try {
      await assertNoSymlinkPath(dir, { leaf: "directory" });
      const entry = await recoveryStat(dir);
      if (!entry?.isDirectory() || fileId(entry) !== identity) return;
      // No recursive removal. A newly arrived file or directory survives.
      await rmdir(dir);
    } catch { return; }
  }
}

/** Move an admitted backup intact or, on directory denial, move only a
 * verified lone file. Reconcile both destinations before reporting failure. */
export async function archiveWorkspaceBackup(backup: string, previous: string, singleFile?: string) {
  const directory = await recoveryStat(backup);
  if (!directory?.isDirectory()) return;
  await assertNoSymlinkPath(path.dirname(previous), { leaf: "directory" });
  const archive = previous + "-" + path.basename(path.dirname(backup));
  if (await recoveryStat(archive)) return;
  let renameError: unknown;
  try {
    await renameWithWindowsRetry(backup, archive);
  } catch (error) {
    renameError = error;
  }
  const movedDirectory = await recoveryStat(archive);
  if (movedDirectory?.isDirectory() && fileId(movedDirectory) === fileId(directory)) {
    return { path: archive, interrupted: !!renameError };
  }
  if (!singleFile || (renameError as NodeJS.ErrnoException | undefined)?.code !== "EPERM") return;

  await assertNoSymlinkPath(singleFile, { leaf: "file" });
  const original = await recoveryStat(singleFile);
  if (!original?.isFile()) return;
  const relative = path.relative(backup, singleFile);
  const parts = relative.split(path.sep);
  const sourceDirs = new Map<string, string>();
  let parent = backup;
  for (const part of parts) {
    const entry = await recoveryStat(parent);
    if (!entry?.isDirectory()) return;
    const names = await readdir(parent);
    if (names.length !== 1 || names[0] !== part) return;
    sourceDirs.set(parent, fileId(entry));
    parent = path.join(parent, part);
  }
  if (sourceDirs.get(backup) !== fileId(directory)) return;
  const fallback = archive + "-" + fileId(original);
  const saved = path.join(fallback, relative);
  const created = new Map<string, string>();
  let interrupted = false;
  try {
    parent = fallback;
    for (const part of parts) {
      await assertNoSymlinkPath(parent, { leaf: "directory", allowMissing: true });
      await mkdir(parent, { mode: 0o700 });
      const entry = await recoveryStat(parent);
      if (!entry?.isDirectory()) throw new Error("Archive directory changed at " + parent);
      created.set(parent, fileId(entry));
      parent = path.join(parent, part);
    }
    await assertNoSymlinkPath(path.dirname(saved), { leaf: "directory" });
    moveSlotExclusive(singleFile, saved);
  } catch {
    interrupted = true;
  }
  const landed = await recoveryStat(saved).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOTDIR") return null;
    throw error;
  });
  if (landed?.isFile() && fileId(landed) === fileId(original)) {
    await removeArchiveScaffold(sourceDirs);
    return { path: fallback, interrupted };
  }
  await removeArchiveScaffold(created);
}

/** Paths relative to the project. A transaction may contain both backup and
 * work after interrupted rollback, so report its whole root. Ordinary versions
 * are grouped to keep the list usable even after thousands of saves. */
export async function workspaceRecoveryPaths(workspaceDir: string): Promise<string[]> {
  const meta = path.join(workspaceDir, ".pressmake");
  await assertNoSymlinkPath(meta, { leaf: "directory" });
  const entries = await readdir(meta, { withFileTypes: true });
  const paths = entries.filter(e => e.isDirectory() &&
    (/^restore-[a-zA-Z0-9]{6}$/.test(e.name) || e.name === limits.workspace.directory))
    .map(e => ".pressmake/" + e.name);
  if (entries.some(e => e.isDirectory() && e.name === "creator-session")) {
    const dir = path.join(meta, "creator-session");
    // An inaccessible session must not hide already discovered workspace backups.
    const session = await assertNoSymlinkPath(dir, { leaf: "directory" })
      .then(() => readdir(dir, { withFileTypes: true })).catch(() => null);
    if (!session) paths.push(".pressmake/creator-session");
    for (const entry of session ?? []) {
      if (entry.isDirectory() && (entry.name === limits.config.directory || entry.name === "mirror-pending" || entry.name === "mirror-separate" ||
          /^mirror-(conflict|complete)-[a-f0-9-]+$/i.test(entry.name))) {
        paths.push(".pressmake/creator-session/" + entry.name);
      }
    }
  }
  return paths.sort();
}

export interface RecoveryRecord {
  path: string;
  kind: HistoryKind | "transaction";
  admittedBytes?: number;
  retainedAtMs?: number;
  relatedPath?: string;
  logicalBytes: number;
  /** Sum of regular file blocks. May include shared CoW extents. */
  allocatedBytes: number;
  files: number;
  incomplete: boolean;
  /** Project-relative paths where this read-only walk could not inspect an entry. */
  incompletePaths?: string[];
}

/** Explicit, read-only inventory; never walk thousands of versions on a
 * normal save or status. A changed/inaccessible entry remains discoverable. */
export async function workspaceRecoveryInventory(workspaceDir: string) {
  const paths = await workspaceRecoveryPaths(workspaceDir);
  const discovered = new Set(paths);
  const history = await projectHistory(workspaceDir);
  const capacity = history.map(({ kind, entries }) => summarizeHistory(kind, entries, workspaceDir));
  type Item = Pick<RecoveryRecord, "path" | "kind" | "relatedPath"> & {
    scan: Awaited<ReturnType<typeof scanRecoveryTree>> | undefined;
  };
  const items = paths.flatMap((root): Item[] => {
    const bucket = history.find(({ kind }) => limits[kind].directory === path.basename(root));
    if (!bucket) return [{ path: root, kind: "transaction", scan: undefined }];
    return bucket.entries.map(entry => {
      const related = ".pressmake/" + entry.transaction;
      return {
        path: root + "/" + entry.name,
        kind: entry.charged ? bucket.kind : "transaction",
        ...(entry.transaction && discovered.has(related) ? { relatedPath: related } : {}),
        scan: entry.scan,
      };
    });
  });
  const records = await runBoundedParallel(items, 8, async item => {
    const { scan: cached, ...entry } = item;
    const { logicalBytes, allocatedBytes, files, incompletePaths } =
      cached ?? await scanRecoveryTree(path.join(workspaceDir, item.path));
    const record: RecoveryRecord = {
      ...entry, logicalBytes, allocatedBytes, files, incomplete: incompletePaths.length > 0,
      ...(incompletePaths.length ? { incompletePaths: recoveryPathsFrom(workspaceDir, incompletePaths) } : {}),
    };
    const name = /^(\d+)-(\d+)-/.exec(path.basename(item.path));
    if (name && item.kind !== "transaction") {
      record.admittedBytes = Number(name[1]);
      record.retainedAtMs = Number(name[2]);
    }
    return record;
  });
  return { paths, capacity, records };
}
