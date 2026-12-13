import { randomUUID } from "node:crypto";
import path from "node:path";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { LedgerConflictError, LocalLedger, assertNoSymlinkPath, withExclusiveWorkspaceLock } from "@pressmake/core";
import { computeTrackedSourceDigest, sha256Hex } from "@pressmake/protocol/node";

export const SESSION_SUBDIR = path.join(".pressmake", "creator-session");
export const JOURNAL_FILE = "journal.json";

export function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const indent = path.basename(filePath) === JOURNAL_FILE ? undefined : 2;
  return atomicWriteFile(filePath, `${JSON.stringify(data, null, indent)}\n`);
}

export async function atomicWriteFile(filePath: string, content: string | Buffer): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmpPath, content, { flag: "wx" });
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function archiveCreatorDraftJournal(sessionDir: string, fallback: unknown, expectedVersion?: string,
  assertPublication?: () => void): Promise<string> {
  return withDraftWorkspaceLock(path.resolve(sessionDir, "../.."), async () => {
    assertPublication?.();
    if (expectedVersion === undefined) return archiveJournalLocked(sessionDir, fallback);
    const current = await tryReadJson<JournalIdentity>(path.join(sessionDir, JOURNAL_FILE));
    if (journalVersion(current) !== expectedVersion) throw new DraftJournalConflict(false);
    return archiveJournalLocked(sessionDir, current ?? fallback, current !== null);
  });
}

export async function archiveJournalLocked(sessionDir: string, journal: unknown, copyOriginal = false): Promise<string> {
  const file = `journal-before-source-change-${randomUUID()}.json`;
  const destination = path.join(sessionDir, file);
  if (copyOriginal) {
    const source = path.join(sessionDir, JOURNAL_FILE);
    await assertNoSymlinkPath(source, { leaf: "file" });
    await atomicWriteFile(destination, await readFile(source));
  } else {
    await atomicWriteJson(destination, journal);
  }
  return file;
}

export async function assertSessionDirUsable(workspaceDir: string): Promise<void> {
  // On Windows, readFile("<regular-file>/journal.json") yields ENOENT instead of POSIX ENOTDIR.
  // Explicitly stat each existing session directory segment so corrupt/non-directory storage
  // fails deterministically across Windows and POSIX before attempting reads or writes.
  const dirs = [
    path.join(workspaceDir, ".pressmake"),
    path.join(workspaceDir, SESSION_SUBDIR),
  ];
  for (const dirPath of dirs) {
    try {
      const info = await lstat(dirPath);
      if (!info.isDirectory()) {
        const err = new Error(
          `ENOTDIR: creator-session path is not a directory, stat '${dirPath}'`,
        ) as NodeJS.ErrnoException;
        err.code = "ENOTDIR";
        throw err;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

export async function tryReadJson<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function appendCheckpointLocked<T>(file: string, record: T, persistDraft?: () => Promise<void>): Promise<void> {
  const previous = await tryReadJson<T[]>(file);
  await atomicWriteJson(file, [...(previous ?? []), record]);
  try {
    await persistDraft?.();
  } catch (error) {
    // The workspace lock still excludes other index writers. Undo an unpublished
    // checkpoint if its journal (including derived files) could not be saved.
    if (previous) await atomicWriteJson(file, previous);
    else await rm(file, { force: true });
    throw error;
  }
}

interface JournalIdentity {
  readonly projectId: string;
  readonly baseSourceRev?: string;
  readonly generation?: string;
}
export type ReadDraftBase = () => { sourceRev: string; casVersion: number; originalRevision?: number };

export function readDraftBase(workspaceDir: string, projectId: string, reader?: ReadDraftBase): ReturnType<ReadDraftBase> | undefined {
  if (!reader) {
    try { return LocalLedger.readWorkspaceBase(path.join(workspaceDir, ".pressmake", "ledger.sqlite"), projectId); }
    catch (error) {
      if (error instanceof LedgerConflictError) throw new DraftJournalConflict(false);
      throw error;
    }
  }
  const base = reader();
  if (!base || !Number.isSafeInteger(base.casVersion) || base.casVersion < 0 || !base.sourceRev) {
    throw new DraftJournalConflict(false);
  }
  return base;
}

export function journalVersion(journal: JournalIdentity | null): string {
  if (journal === null) return "absent";
  // Legacy files have no generation. Compare their complete contents until the first guarded commit.
  const generation = journal.generation ?? sha256Hex(JSON.stringify(journal));
  return JSON.stringify([journal.projectId, journal.baseSourceRev, generation]);
}

export class DraftJournalConflict extends Error {
  constructor(readonly sameBase: boolean) {
    super(sameBase ? "Another session changed the draft. Review the latest draft and retry."
      : "The project baseline changed. Reopen the project to continue editing.");
  }
}

export async function withDraftWorkspaceLock<T>(workspaceDir: string, task: () => Promise<T>): Promise<T> {
  const workspace = await realpath(workspaceDir);
  const locksDir = path.join(workspace, ".pressmake", "cas", "locks");
  await assertNoSymlinkPath(path.join(locksDir, sha256Hex(workspace).slice(0, 24) + ".lock.sqlite"),
    { leaf: "file", allowMissing: true });
  return withExclusiveWorkspaceLock(locksDir, workspace, task);
}

export class DraftJournalStorage {
  version: string;
  readonly openedVersion: string;
  // Standalone callers can opt into mirroring the draft config into the tracked workspace.
  mirroredSourceRev?: string;

  constructor(readonly workspaceDir: string, readonly projectId: string, readonly journalPath: string, persisted: JournalIdentity | null,
    readonly readBase: ReadDraftBase | undefined, public baseCasVersion: number | undefined) {
    this.version = this.openedVersion = journalVersion(persisted);
  }

  async assertCurrent(baseSourceRev: string, rebasing = false): Promise<number | undefined> {
    const currentBase = readDraftBase(this.workspaceDir, this.projectId, this.readBase);
    if (!currentBase && this.baseCasVersion !== undefined) throw new DraftJournalConflict(false);
    if (currentBase) {
      if (currentBase.sourceRev !== baseSourceRev || (!rebasing && currentBase.casVersion !== this.baseCasVersion)) {
        throw new DraftJournalConflict(false);
      }
    }
    if (!this.readBase) {
      const expected = rebasing ? baseSourceRev : this.mirroredSourceRev ?? baseSourceRev;
      if (await computeTrackedSourceDigest(this.workspaceDir) !== expected) throw new DraftJournalConflict(false);
    }
    const journal = await tryReadJson<JournalIdentity>(this.journalPath);
    if (this.version !== journalVersion(journal)) throw new DraftJournalConflict(journal?.baseSourceRev === baseSourceRev);
    return currentBase?.casVersion;
  }

  withCurrent<T>(base: string, task: (verifiedCasVersion: number | undefined) => Promise<T>, rebasing = false): Promise<T> {
    return withDraftWorkspaceLock(this.workspaceDir, async () => {
      const verifiedCasVersion = await this.assertCurrent(base, rebasing);
      return task(verifiedCasVersion);
    });
  }
}
