import { execFile } from "node:child_process";
import { closeSync, constants as fsConstants, createReadStream, createWriteStream, fstatSync, lstatSync, openSync, readSync, unlinkSync } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  statfs,
} from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  ArtifactManifestSchema,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  isIgnoredSourceEntry,
  canonicalJson,
  inferArtifactContentType,
  isValidSha256Hex,
  MAX_WORKSPACE_CONFLICT_FILES,
  type ArtifactFileEntry,
  type ArtifactManifest,
  type BuiltArtifact,
  type PlaytestEvidence,
  type ServingProfile,
} from "@pressmake/protocol";
import {
  assertNoPortablePathCollisions,
  listTrackedSourceFiles,
  isGeneratedSlotVersion,
  readOwnedSlotFiles,
  SLOT_CUSTODY_FILE,
  slotOwnershipFields,
  slotFileIdentity,
  type SlotVersion,
  type SlotFileWitness,
  runBoundedParallel,
  normalizeAndHashManifest,
  sha256FileStreaming,
  sha256Hex,
} from "@pressmake/protocol/node";
import {
  SandboxViolationError,
  assertLocalNonNetworkRoot,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  isForbiddenWorkspaceSegment,
  isOutsideRoot,
  openVerifiedRegularFile,
  readRegularFileBounded,
  renameWithWindowsRetry,
} from "./sandbox.js";

import { moveSlotExclusive } from "./slot-move.js";
import { isProcessAlive } from "./lock.js";
import { archiveWorkspaceBackup, checkHistoryCapacity, previousFileDestination } from "./recovery-files.js";
import { copyOwnedSlotFile, bindSlotWitnesses } from "./asset-slot-history.js";

// Darwin statfs(2) filesystem type for locally mounted APFS volumes.
const DARWIN_APFS_TYPE = 26;
const DARWIN_COW_MIN_BYTES = 1024 * 1024;
const IO_CONCURRENCY = 8;
const DARWIN_COW_CONCURRENCY = 4;
const EXTERNAL_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/** Minimum file size (64 KiB) eligible for stat-keyed SHA-256 caching on immutable/large workspace files. */
export const SOURCE_STAT_HASH_CACHE_MIN_BYTES = 64 * 1024;
const MAX_SOURCE_STAT_HASH_CACHE_ENTRIES = 2048;
const SOURCE_STAT_CACHE_MIN_AGE_NS = 1_000_000_000n;

const COW_FALLBACK_ERRNOS = new Set([
  "EXDEV",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EPERM",
  "EACCES",
  "EINVAL",
  "ENOSYS",
  "ENOTTY",
]);

interface SourceStatHashCacheEntry {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly sha256Hex: string;
  readonly bytes: number;
}

const sourceStatHashCache = new Map<string, SourceStatHashCacheEntry>();
let sourceStatHashCacheHits = 0;
let sourceStatHashCacheMisses = 0;

export function getSourceStatHashCacheStats(): {
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
} {
  return {
    entries: sourceStatHashCache.size,
    hits: sourceStatHashCacheHits,
    misses: sourceStatHashCacheMisses,
  };
}

export function clearSourceStatHashCache(): void {
  sourceStatHashCache.clear();
  sourceStatHashCacheHits = 0;
  sourceStatHashCacheMisses = 0;
}

function statHashCacheKey(st: { dev: bigint; ino: bigint }): string {
  return `${st.dev.toString()}:${st.ino.toString()}`;
}

function canCacheSourceStat(st: { dev: bigint; ino: bigint; size: bigint; ctimeNs: bigint }): boolean {
  // Windows can report unstable IDs and delay file times until writer handles close.
  // Coarse clocks can stamp successive writes with the same time. Let the change time age
  // before caching so even a sub-millisecond stamp from a coarse kernel clock is safe.
  return process.platform !== "win32" && st.dev !== 0n && st.ino !== 0n &&
    st.ctimeNs % 1_000_000n !== 0n && st.size >= BigInt(SOURCE_STAT_HASH_CACHE_MIN_BYTES) &&
    BigInt(Date.now()) * 1_000_000n - st.ctimeNs >= SOURCE_STAT_CACHE_MIN_AGE_NS;
}

function lookupSourceStatHashCache(
  st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
): { sha256Hex: string; bytes: number } | null {
  if (!canCacheSourceStat(st)) return null;
  const key = statHashCacheKey(st);
  const hit = sourceStatHashCache.get(key);
  if (
    !hit ||
    hit.dev !== st.dev ||
    hit.ino !== st.ino ||
    hit.size !== st.size ||
    hit.mtimeNs !== st.mtimeNs ||
    hit.ctimeNs !== st.ctimeNs
  ) {
    return null;
  }
  sourceStatHashCache.delete(key);
  sourceStatHashCache.set(key, hit);
  sourceStatHashCacheHits += 1;
  return { sha256Hex: hit.sha256Hex, bytes: hit.bytes };
}

function storeSourceStatHashCache(
  st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
  result: { sha256Hex: string; bytes: number },
): void {
  if (!canCacheSourceStat(st)) return;
  const key = statHashCacheKey(st);
  if (sourceStatHashCache.has(key)) {
    sourceStatHashCache.delete(key);
  } else if (sourceStatHashCache.size >= MAX_SOURCE_STAT_HASH_CACHE_ENTRIES) {
    const oldest = sourceStatHashCache.keys().next().value;
    if (oldest !== undefined) sourceStatHashCache.delete(oldest);
  }
  sourceStatHashCache.set(key, {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    sha256Hex: result.sha256Hex,
    bytes: result.bytes,
  });
}

const verifiedManifestBlobMode = new WeakMap<SourceSnapshotManifest, boolean>();

/**
 * Rejects case-equivalent duplicate file paths and file/directory conflicts upfront
 * before starting parallel copies (protects case-insensitive macOS APFS and Windows NTFS).
 */
export function assertNoCaseEquivalentPaths(relPaths: readonly string[]): void {
  try {
    assertNoPortablePathCollisions(relPaths);
  } catch (err) {
    throw new SandboxViolationError(err instanceof Error ? err.message : String(err));
  }
}

export { runBoundedParallel } from "@pressmake/protocol/node";

async function verifyCanonicalWorkspaceRoot(targetDir: string): Promise<string> {
  assertLocalNonNetworkRoot(targetDir);
  await assertNoSymlinkPath(targetDir, { leaf: "directory" });
  const expectedRoot = await lstat(targetDir, { bigint: true });
  const canonicalRoot = await realpath(targetDir);
  assertLocalNonNetworkRoot(canonicalRoot);
  const actualRoot = await lstat(canonicalRoot, { bigint: true });
  if (
    !expectedRoot.isDirectory() ||
    !actualRoot.isDirectory() ||
    expectedRoot.dev !== actualRoot.dev ||
    expectedRoot.ino !== actualRoot.ino
  ) {
    throw new SandboxViolationError(`Workspace root changed during path resolution: ${targetDir}`);
  }
  return canonicalRoot;
}

async function ensureUniqueParentDirsNoSymlink(
  canonicalRoot: string,
  relPaths: readonly string[],
  signal?: AbortSignal,
  enforceWorkspaceSegments = true,
): Promise<void> {
  const uniqueDirs = new Set<string>();
  for (const rel of relPaths) {
    const normalized = assertSafeRelativePosixPath(rel);
    const segments = normalized.split("/");
    if (enforceWorkspaceSegments) {
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]!;
        if (isForbiddenWorkspaceSegment(seg, i === 0)) {
          throw new SandboxViolationError(`Access to restricted directory/segment "${seg}" is forbidden`);
        }
      }
    }
    const candidate = path.resolve(canonicalRoot, normalized);
    if (isOutsideRoot(path.relative(canonicalRoot, candidate))) {
      throw new SandboxViolationError(`Path escapes workspace root: ${rel}`);
    }
    for (let i = 1; i < segments.length; i++) {
      uniqueDirs.add(segments.slice(0, i).join("/"));
    }
  }
  const sortedDirs = [...uniqueDirs].sort();
  for (const relDir of sortedDirs) {
    signal?.throwIfAborted();
    const absDir = path.join(canonicalRoot, relDir);
    try {
      const st = await lstat(absDir);
      if (st.isSymbolicLink()) {
        throw new SandboxViolationError(`Symlink parent directory forbidden: ${relDir}`);
      }
      if (!st.isDirectory()) {
        throw new SandboxViolationError(`Parent path segment "${relDir}" is not a directory`);
      }
    } catch (err) {
      if (err instanceof SandboxViolationError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        try {
          await mkdir(absDir);
        } catch (mkdirErr) {
          if ((mkdirErr as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirErr;
        }
        const st = await lstat(absDir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new SandboxViolationError(`Created parent "${relDir}" failed directory check`);
        }
      } else {
        throw err;
      }
    }
  }
}

async function probeDarwinVolumeHint(dirPath: string): Promise<{ dev: number; isApfs: boolean } | undefined> {
  if (process.platform !== "darwin") return undefined;
  const [destinationVolume, filesystem] = await Promise.all([stat(dirPath), statfs(dirPath)]);
  return { dev: destinationVolume.dev, isApfs: filesystem.type === DARWIN_APFS_TYPE };
}

interface SourceSnapshotManifest {
  schemaVersion: 1;
  files: Array<{ path: string; sha256Hex: string; bytes: number }>;
  ownedSlotVersions?: SlotVersion[];
}

function parseSourceSnapshotManifest(raw: string, sourceRev: string): SourceSnapshotManifest {
  const manifest = JSON.parse(raw) as SourceSnapshotManifest;
  if (sha256Hex(canonicalJson(manifest)) !== sourceRev) {
    throw new Error(`Source manifest digest mismatch for sourceRev ${sourceRev}`);
  }
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || manifest.files.some((entry) =>
    !entry || typeof entry.path !== "string" || typeof entry.sha256Hex !== "string" ||
    !isValidSha256Hex(entry.sha256Hex) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0,
  )) {
    throw new Error(`Invalid source manifest for sourceRev ${sourceRev}`);
  }
  const paths = new Set(manifest.files.map((entry) => assertTrackedSourcePath(entry.path)));
  if (manifest.ownedSlotVersions !== undefined) {
    const hashes = new Map(manifest.files.map(f => [f.path, f.sha256Hex]));
    if (!Array.isArray(manifest.ownedSlotVersions) || manifest.ownedSlotVersions.some(r =>
      !r || typeof r.path !== "string" || typeof r.hash !== "string" || typeof r.slotId !== "string" ||
      !isGeneratedSlotVersion(r) || hashes.get(r.path) !== r.hash)) throw new Error("Invalid source slot ownership");
  }
  if (paths.size !== manifest.files.length) throw new Error("Duplicate paths in source manifest");
  for (const rel of paths) {
    for (let end = rel.indexOf("/"); end !== -1; end = rel.indexOf("/", end + 1)) {
      if (paths.has(rel.slice(0, end))) {
        throw new Error(`Conflicting file and directory in source manifest: ${rel}`);
      }
    }
  }
  return manifest;
}

type SourceFileView = SourceSnapshotManifest["files"][number] & { ownedBySlot?: string };
function sourceFileViews(manifest: SourceSnapshotManifest): SourceFileView[] {
  if (!manifest.ownedSlotVersions?.length) return manifest.files;
  const owners = new Map(manifest.ownedSlotVersions.map(r => [r.path, r.slotId]));
  return manifest.files.map(file => owners.has(file.path) ? { ...file, ownedBySlot: owners.get(file.path)! } : file);
}

export function listChangedSourceEntries(
  before: readonly Readonly<SourceFileView>[],
  after: readonly Readonly<SourceFileView>[],
): string[] {
  const remaining = new Map(before.map((entry) => [entry.path, entry]));
  const changed: string[] = [];
  for (const entry of after) {
    const previous = remaining.get(entry.path);
    if (previous?.sha256Hex !== entry.sha256Hex || previous.bytes !== entry.bytes || previous.ownedBySlot !== entry.ownedBySlot) changed.push(entry.path);
    remaining.delete(entry.path);
  }
  return [...changed, ...remaining.keys()].sort();
}

// SQLite transactions are synchronous. Bound these reads to authenticated manifest and policy files.
export function readBoundedCasFileSync(filePath: string, maxBytes: number): Buffer {
  assertNoSymlinkPathSync(filePath, { leaf: "file" });
  const fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) throw new Error(`Invalid or oversized CAS file: ${filePath}`);
    const bytes = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!read) throw new Error(`CAS file changed while reading: ${filePath}`);
      offset += read;
    }
    if (readSync(fd, Buffer.allocUnsafe(1), 0, 1, null)) {
      throw new Error(`CAS file changed while reading: ${filePath}`);
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function openSourceSnapshotForCommit(storeRoot: string, sourceRev: string) {
  if (!isValidSha256Hex(sourceRev)) throw new Error(`Invalid source revision digest: ${sourceRev}`);
  const dir = path.join(storeRoot, "sources", sourceRev);
  const sealed = JSON.parse(readBoundedCasFileSync(path.join(dir, "sealed.json"), 4096).toString("utf8"));
  const isBlobBacked = sealed.schemaVersion === 2 && sealed.storageMode === "blobs";
  if ((!isBlobBacked && sealed.schemaVersion !== 1) || sealed.sourceRev !== sourceRev) {
    throw new Error(`Corrupted sealed.json for sourceRev ${sourceRev}`);
  }
  const manifest = parseSourceSnapshotManifest(
    readBoundedCasFileSync(path.join(dir, "source-manifest.json"), 32 * 1024 * 1024).toString("utf8"),
    sourceRev,
  );
  return {
    files: sourceFileViews(manifest),
    readFile(file: string): string | undefined {
      const entry = manifest.files.find((item) => item.path === file);
      if (!entry) return undefined;
      const filename = isBlobBacked
        ? path.join(storeRoot, "blobs", entry.sha256Hex.slice(0, 2), entry.sha256Hex)
        : path.join(dir, "tree", entry.path);
      const bytes = readBoundedCasFileSync(filename, Math.min(entry.bytes, 1024 * 1024));
      if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256Hex) {
        throw new Error(`Source file integrity mismatch for ${entry.path}`);
      }
      return bytes.toString("utf8");
    },
  };
}

export interface VerifiedSourceSnapshot {
  files: readonly Readonly<SourceFileView>[];
  readFile(relPath: string, maxBytes: number): Promise<Buffer | null>;
}

const MAX_SOURCE_TEXT_BYTES = 16 * 1024 * 1024;

export interface CasStorageUsage {
  totalBytes: number;
  blobsBytes: number;
  sourcesBytes: number;
  artifactsBytes: number;
  evidenceBytes: number;
  candidatesBytes: number;
  stagingBytes: number;
  blobCount: number;
  sourceSnapshotCount: number;
  artifactCount: number;
  evidenceCount: number;
  reclaimableBytes: number;
}

export interface CasPrunePolicy {
  protectedSourceRevs: ReadonlySet<string>;
  keepArtifactDigests: ReadonlySet<string>;
  keepEvidenceIds: ReadonlySet<string>;
  keepCandidateBasenames?: ReadonlySet<string>;
  /** Active staging directory basenames (e.g., live draft preview) that MUST NOT be deleted. */
  keepStagingBasenames?: ReadonlySet<string>;
  /** Minimum age (ms) before unreferenced objects are pruned; default 0 for explicit user cleanup. */
  minAgeMs?: number;
}

export interface CasPruneResult {
  freedBytes: number;
  removedSources: number;
  removedArtifacts: number;
  removedEvidence: number;
  removedCandidates: number;
  removedBlobs: number;
  usageAfter: CasStorageUsage;
}

export function inferContentType(filePath: string): string {
  return inferArtifactContentType(filePath);
}

// Only tolerate explicit unsupported-dir-fsync errnos; NEVER swallow EPERM/EACCES/EIO!
const UNSUPPORTED_DIR_FSYNC_CODES = new Set([
  "EINVAL",
  "EISDIR",
  "EBADF",
  "EROFS",
  "ENOTSUP",
  "ENOSYS",
]);

export async function syncDir(dirPath: string): Promise<void> {
  // Windows NTFS FlushFileBuffers does not support read-only directory handles opened via libuv.
  // On win32, individual file fsync + atomic same-volume rename + startup reference verification
  // provide process-crash safety; on POSIX (macOS/Linux) NEVER swallow EPERM/EACCES/EIO!
  if (process.platform === "win32") {
    return;
  }
  try {
    const fh = await open(dirPath, fsConstants.O_RDONLY);
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && UNSUPPORTED_DIR_FSYNC_CODES.has(code)) {
      return;
    }
    throw err;
  }
}

async function syncDirTree(rootDir: string): Promise<void> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await syncDirTree(path.join(rootDir, entry.name));
    }
  }
  await syncDir(rootDir);
}

async function renameWithWindowsBackoff(src: string, dest: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 5 : 1;
  let delayMs = 20;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const retryable =
        process.platform === "win32" &&
        (code === "EPERM" || code === "EACCES" || code === "EBUSY");
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, delayMs));
      delayMs *= 2;
    }
  }
}

async function writeFileDurable(filePath: string, data: Uint8Array | string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const fh = await open(filePath, "w");
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function writeFileAtomicDurable(filePath: string, data: Uint8Array | string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${randomUUID()}`);
  try {
    await writeFileDurable(tmp, data);
    await renameWithWindowsBackoff(tmp, filePath);
    await syncDir(dir);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Streams a regular non-symlink file into SHA-256 without loading >64 MiB binary assets into RAM.
 * Eligible large files reuse a hash for unchanged identity, size and file times on the verified handle.
 */
export async function hashRegularFileStreamingNoFollow(
  filePath: string,
  signal?: AbortSignal,
  opts?: { useStatCache?: boolean },
): Promise<{ sha256Hex: string; bytes: number }> {
  signal?.throwIfAborted();
  const fh = await openVerifiedRegularFile(filePath);
  try {
    const before = await fh.stat({ bigint: true });
    signal?.throwIfAborted();
    if (opts?.useStatCache) {
      const cached = lookupSourceStatHashCache(before);
      if (cached) return cached;
    }
    const beforeSize = Number(before.size);
    const hash = createHash("sha256");
    let bytes = 0;
    const chunk = Buffer.allocUnsafe(Math.min(beforeSize + 1, 1024 * 1024));
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, beforeSize - bytes + 1), null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      bytes += bytesRead;
      if (bytes > beforeSize) break;
    }
    const after = await fh.stat({ bigint: true });
    if (
      BigInt(bytes) !== before.size ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      throw new Error(`File changed while hashing: ${filePath}`);
    }
    signal?.throwIfAborted();
    const result = { sha256Hex: hash.digest("hex"), bytes };
    if (opts?.useStatCache && before.size >= BigInt(SOURCE_STAT_HASH_CACHE_MIN_BYTES)) {
      sourceStatHashCacheMisses += 1;
      storeSourceStatHashCache(after, result);
    }
    return result;
  } finally {
    await fh.close();
  }
}

/**
 * Materializes an independent writable file, preferring zero-copy Copy-on-Write:
 * - On macOS same-volume APFS for large files (>= 1 MiB), uses native `clonefile(2)` via `/bin/cp -c -P`
 *   (because libuv's `uv_fs_copyfile` on Darwin does not invoke `clonefile(2)`).
 * - On Linux, uses `copyFile(..., COPYFILE_EXCL | COPYFILE_FICLONE_FORCE)` to detect a successful clone.
 * - On all remaining paths/platforms, attempts `copyFile(..., COPYFILE_EXCL | COPYFILE_FICLONE)` and falls back
 *   safely to plain `copyFile(..., COPYFILE_EXCL)` whenever CoW flags are unsupported by the filesystem.
 */
export async function copyFileCowOrStream(
  srcPath: string,
  destPath: string,
  bytesHint?: number,
  options?: {
    skipMkdir?: boolean | undefined;
    destVolumeHint?: { dev: number; isApfs: boolean } | undefined;
    copyFileImpl?: typeof copyFile | undefined;
  },
): Promise<"cow" | "copy"> {
  const sourceStat = await lstat(srcPath, { bigint: true });
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new SandboxViolationError(`Symlink or non-regular file forbidden in CoW copy: ${srcPath}`);
  }
  const parent = path.dirname(destPath);
  if (!options?.skipMkdir) {
    await mkdir(parent, { recursive: true });
  }
  const copyFn = options?.copyFileImpl ?? copyFile;
  let mode: "cow" | "copy" = "copy";

  if (
    !options?.copyFileImpl &&
    process.platform === "darwin" &&
    (bytesHint === undefined || bytesHint >= DARWIN_COW_MIN_BYTES)
  ) {
    let destDev: number;
    let destIsApfs: boolean;
    if (options?.destVolumeHint) {
      destDev = options.destVolumeHint.dev;
      destIsApfs = options.destVolumeHint.isApfs;
    } else {
      const [destinationVolume, filesystem] = await Promise.all([stat(parent), statfs(parent)]);
      destDev = destinationVolume.dev;
      destIsApfs = filesystem.type === DARWIN_APFS_TYPE;
    }
    if (Number(sourceStat.dev) === destDev && destIsApfs) {
      try {
        await lstat(destPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        const scratch = await mkdtemp(path.join(parent, ".pm-clone-"));
        const cloned = path.join(scratch, "file");
        try {
          const clonedOk = await execFileAsync("/bin/cp", ["-c", "-P", "--", srcPath, cloned], { timeout: 15_000 })
            .then(() => true, () => false);
          if (clonedOk) {
            const clonedStat = await lstat(cloned);
            if (clonedStat.isSymbolicLink() || !clonedStat.isFile()) {
              throw new SandboxViolationError(`CoW copy did not produce a regular file: ${destPath}`);
            }
            // Publish exclusively, including when another writer creates destPath during the clone.
            await link(cloned, destPath);
            mode = "cow";
          }
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
    }
  } else if (fsConstants.COPYFILE_FICLONE_FORCE && (process.platform === "linux" || options?.copyFileImpl)) {
    try {
      await copyFn(srcPath, destPath, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE);
      mode = "cow";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !COW_FALLBACK_ERRNOS.has(code)) {
        throw err;
      }
    }
  }

  if (mode === "copy") {
    if (fsConstants.COPYFILE_FICLONE) {
      try {
        await copyFn(srcPath, destPath, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!code || !COW_FALLBACK_ERRNOS.has(code)) {
          throw err;
        }
        await copyFn(srcPath, destPath, fsConstants.COPYFILE_EXCL);
      }
    } else {
      await copyFn(srcPath, destPath, fsConstants.COPYFILE_EXCL);
    }
  }

  if (mode === "cow" && options?.copyFileImpl) {
    const destStat = await lstat(destPath);
    if (destStat.isSymbolicLink() || !destStat.isFile()) {
      throw new SandboxViolationError(`CoW copy did not produce a regular file: ${destPath}`);
    }
  }
  if (process.platform !== "win32" && (sourceStat.mode & 0o777n) !== 0o644n) {
    await chmod(destPath, 0o644);
  }
  return mode;
}

export async function copyTrackedWorkspace(src: string, dest: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const canonicalSrc = await verifyCanonicalWorkspaceRoot(src);
  const owned = new Map((await readOwnedSlotFiles(canonicalSrc)).map(r => [r.path, r]));
  const copied: SlotFileWitness[] = [];
  const paths = await listTrackedSourceFiles(canonicalSrc, signal);
  assertNoCaseEquivalentPaths(paths);
  await assertNoSymlinkPath(dest, { leaf: "directory", allowMissing: true });
  await mkdir(dest, { recursive: true });
  const canonicalDest = await verifyCanonicalWorkspaceRoot(dest);
  await ensureUniqueParentDirsNoSymlink(canonicalDest, paths, signal);
  const destVolumeHint = await probeDarwinVolumeHint(canonicalDest);

  const sized = await runBoundedParallel(
    paths,
    IO_CONCURRENCY,
    async (rel) => {
      signal?.throwIfAborted();
      const input = path.join(canonicalSrc, rel);
      const st = await lstat(input, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new SandboxViolationError(`Symlink or non-regular file forbidden in workspace: ${rel}`);
      }
      return { input, destPath: path.join(canonicalDest, rel), size: Number(st.size) };
    },
    signal,
  );

  const copyOne = async (item: (typeof sized)[number]): Promise<void> => {
    signal?.throwIfAborted();
    await assertNoSymlinkPath(item.input, { leaf: "file" });
    const copy = (dest: string) => copyFileCowOrStream(item.input, dest, item.size, {
      skipMkdir: true,
      destVolumeHint,
    });
    const record = owned.get(path.relative(canonicalDest, item.destPath).split(path.sep).join("/"));
    if (record) await copyOwnedSlotFile(item.destPath, record, copy, copied);
    else await copy(item.destPath);
  };

  if (process.platform === "darwin") {
    const cowItems = sized.filter((item) => item.size >= DARWIN_COW_MIN_BYTES);
    const copyItems = sized.filter((item) => item.size < DARWIN_COW_MIN_BYTES);
    await runBoundedParallel(copyItems, IO_CONCURRENCY, copyOne, signal);
    await runBoundedParallel(cowItems, DARWIN_COW_CONCURRENCY, copyOne, signal);
  } else {
    await runBoundedParallel(sized, IO_CONCURRENCY, copyOne, signal);
  }
  if (copied.length) {
    const stillOwned = new Map((await readOwnedSlotFiles(canonicalSrc)).map(r => [r.path, r.identity]));
    await bindSlotWitnesses(canonicalDest, copied.filter(r => stillOwned.get(r.path) === owned.get(r.path)?.identity));
  }
  signal?.throwIfAborted();
}

/** Removes expired external candidates left by a dead worker, including older unowned runs. */
export async function pruneOrphanedExternalStaging(
  root: string,
  minAgeMs = EXTERNAL_STAGING_MAX_AGE_MS,
): Promise<void> {
  await assertNoSymlinkPath(root, { leaf: "directory", allowMissing: true });
  const entries = await readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("run-")) continue;
    const ownerPid = /^run-(\d+)-[0-9a-f]{8}-/.exec(entry.name)?.[1];
    if (ownerPid && isProcessAlive(Number(ownerPid))) continue;
    const full = path.join(root, entry.name);
    const st = await lstat(full).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (st?.isDirectory() && Date.now() - st.mtimeMs >= minAgeMs) {
      await rm(full, { recursive: true, force: true });
    }
  }
}

/**
 * Streams `srcPath` into `destPath` while verifying exact SHA-256 and byte length on the fly,
 * fsyncing `destPath` so >64 MiB binary blobs store durably with O(1) memory overhead.
 */
async function streamVerifiedCopyDurable(
  srcPath: string,
  destPath: string,
  expectedDigestHex: string,
  expectedBytes: number,
): Promise<void> {
  const hash = createHash("sha256");
  let written = 0;
  const srcFh = await open(srcPath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const dstFh = await open(
      destPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | O_NOFOLLOW,
      0o644,
    );
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024);
      while (true) {
        const { bytesRead } = await srcFh.read(buf, 0, buf.byteLength, null);
        if (bytesRead === 0) break;
        const slice = buf.subarray(0, bytesRead);
        hash.update(slice);
        let offset = 0;
        while (offset < slice.byteLength) {
          const res = await dstFh.write(slice, offset, slice.byteLength - offset);
          offset += res.bytesWritten;
        }
        written += bytesRead;
      }
      await dstFh.sync();
    } finally {
      await dstFh.close();
    }
  } finally {
    await srcFh.close();
  }
  const actualHex = hash.digest("hex");
  if (written !== expectedBytes || actualHex !== expectedDigestHex) {
    await rm(destPath, { force: true }).catch(() => {});
    throw new Error(
      `Source file changed during streaming CAS copy (expected ${expectedDigestHex}/${expectedBytes}B, got ${actualHex}/${written}B)`,
    );
  }
}

async function collectTrackedFilesStrict(rootDir: string, trackedSource: boolean, signal?: AbortSignal): Promise<string[]> {
  if (trackedSource) return listTrackedSourceFiles(rootDir, signal);

  const results: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        results.push(assertSafeRelativePosixPath(path.relative(rootDir, full).split(path.sep).join("/")));
      } else {
        throw new SandboxViolationError(`Symlink or special file forbidden inside tracked tree: ${full}`);
      }
    }
  }
  await walk(rootDir);
  return results.sort();
}

type FileMove = { from: string; to: string; displacedFile?: { dev: bigint; ino: bigint } };

interface PublicationInput {
  workspaceDir: string;
  publishedSourceRev: string;
  /** Omit when snapshotting a manual import directly from the active tree. */
  expectedDisplacedSourceRev?: string;
}

// A two-lock publication must check the budget before SQL, then honor the
// same decision after reacquiring the lock. Only this store issues receipts.
interface HistoryAdmission {
  readonly sourceRev: string;
  readonly before: string;
}

// Reuse only paths proved identical across the live input and the target.
// For a manual import, a file changed since the last publication must still
// be retired even if the candidate exactly matches the captured live file.
function planDisplacement(before: SourceSnapshotManifest, target: SourceSnapshotManifest,
  published?: SourceSnapshotManifest) {
  // Bytes alone cannot distinguish a retained author file from a managed version.
  // Charge exactly the files we will move, including manual changes since publication.
  const live = sourceFileViews(before);
  const changed = new Set(listChangedSourceEntries(live, sourceFileViews(target)));
  if (published && published !== before) {
    for (const name of listChangedSourceEntries(live, sourceFileViews(published))) changed.add(name);
  }
  const unchanged = new Set<string>();
  const files = before.files.filter(file => {
    if (changed.has(file.path)) return true;
    unchanged.add(file.path);
    return false;
  });
  return {
    unchanged,
    bytes: files.reduce((sum, file) => sum + Math.max(4096, file.bytes), 0),
    digest: sha256Hex(canonicalJson({ schemaVersion: 1, files })),
  };
}

// Only paths created by this materialization can be retired. A new arrival
// at an old staging name must never participate in recursive cleanup.
type StageReceipts = Map<string, string>;

function stageReceipt(st: import("node:fs").BigIntStats | undefined) {
  return st?.isFile() && st.ino && st.nlink === 1n
    ? [st.dev, st.ino, st.birthtimeNs, st.mtimeNs, st.size].join(":") : undefined;
}

function stageIdentity(file: string) {
  return stageReceipt(lstatSync(file, { bigint: true, throwIfNoEntry: false }));
}

function recordStageFile(receipts: StageReceipts | undefined, file: string, managed?: SlotFileWitness[]) {
  if (!receipts) return;
  const st = lstatSync(file, { bigint: true });
  if (managed && (!managed.length || slotFileIdentity(st) !== managed[0]!.identity)) {
    throw new Error("Unowned staged texture retained at " + file);
  }
  const id = stageReceipt(st);
  if (!id) throw new Error("Cannot identify staged file: " + file);
  receipts.set(file, id);
}

function retireStageFile(receipts: StageReceipts, file: string) {
  const id = receipts.get(file);
  if (!id || id !== stageIdentity(file)) throw new Error("Unowned staged file retained at " + file);
  // Transfer to a fresh private name FIRST. The receipt is checked on the
  // object that actually moved. Never unlink the old, observable name.
  const claimed = path.join(path.dirname(file), ".retire-" + randomUUID());
  moveSlotExclusive(file, claimed);
  receipts.delete(file);
  if (stageIdentity(claimed) !== id) throw new Error("Staging conflict retained at " + claimed);
  unlinkSync(claimed);
}

// Exercise the actual volume and helper before materialization or the first
// live displacement. A missing binary or unsupported move must fail closed.
async function checkStageTransfer(transaction: string, receipts: StageReceipts) {
  const probe = path.join(transaction, "transfer-" + randomUUID());
  const handle = await open(probe, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
  try {
    const id = stageReceipt(await handle.stat({ bigint: true }));
    if (!id) throw new Error("Cannot attest restore transfer");
    receipts.set(probe, id);
  } finally { await handle.close(); }
  retireStageFile(receipts, probe);
}

async function retireRestoreWork(transaction: string, receipts: StageReceipts) {
  // Do not descend through replacements or sweep up unlisted notes, even in
  // the original transaction. A moved subtree is already absent from work.
  async function clean(dir: string): Promise<void> {
    await assertNoSymlinkPath(dir, { leaf: "directory" });
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) await clean(file);
      else if (item.isFile()) retireStageFile(receipts, file);
      else throw new Error("Unexpected recovery entry " + file);
    }
    await rmdir(dir);
  }
  await clean(transaction);
}

// Forward and reverse installations get independent inodes. A failed write
// stays in its own listed recovery root and cannot occupy the public name.
async function installSlotCopy(from: string, to: string, witness: SlotFileWitness,
  metadata: string, transferred: (installed: SlotFileWitness) => void): Promise<void> {
  const scratch = await mkdtemp(path.join(metadata, "restore-"));
  const ready = path.join(scratch, "work", witness.path);
  await mkdir(path.dirname(ready), { recursive: true });
  // Pin the new object before the last writer closes. The final write time
  // can settle on close, and the public name can inherit a creation time.
  // Neither boundary permits substituting a different object, even byte-for-byte.
  let pin: Awaited<ReturnType<typeof openVerifiedRegularFile>> | undefined;
  try {
    let written: import("node:fs").BigIntStats;
    const input = await openVerifiedRegularFile(from);
    try {
      const initial = await input.stat({ bigint: true });
      if (slotFileIdentity(initial) !== witness.identity) throw new Error("Texture source identity changed");
      const output = await open(ready, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o644);
      try {
        const buffer = Buffer.allocUnsafe(256 * 1024);
        let remaining = Number(initial.size);
        while (remaining > 0) {
          const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, remaining), null);
          if (!bytesRead) throw new Error("Source changed during exclusive texture copy");
          await output.writeFile(buffer.subarray(0, bytesRead));
          remaining -= bytesRead;
        }
        written = await output.stat({ bigint: true });
        const identity = slotFileIdentity(written);
        if (!identity || written.size !== initial.size || written.nlink !== 1n ||
            slotFileIdentity(await input.stat({ bigint: true })) !== witness.identity) {
          throw new Error("Incomplete or changed texture copy");
        }
        pin = await openVerifiedRegularFile(ready);
        if (slotFileIdentity(await pin.stat({ bigint: true })) !== identity) throw new Error("Texture copy replaced");
      } finally { await output.close(); }
    } finally { await input.close(); }

    const before = await pin.stat({ bigint: true });
    if (before.dev !== written.dev || before.ino !== written.ino || before.birthtimeNs !== written.birthtimeNs ||
        before.size !== written.size || before.nlink !== 1n) throw new Error("Texture changed at writer close");
    const identity = slotFileIdentity(before);
    const actual = await hashRegularFileStreamingNoFollow(ready);
    await assertNoSymlinkPath(path.dirname(to), { leaf: "directory" });
    const copy = lstatSync(ready, { bigint: true });
    if (!identity || actual.sha256Hex !== witness.hash || copy.nlink !== 1n || slotFileIdentity(copy) !== identity ||
        slotFileIdentity(lstatSync(from, { bigint: true })) !== witness.identity) {
      throw new Error("Texture changed before publication");
    }
    // Register the exact post-move witness even if the helper reported an
    // error after moving. Otherwise rollback sees the occupied public name.
    let moved = false;
    try {
      moveSlotExclusive(ready, to);
    } finally {
      const held = fstatSync(pin.fd, { bigint: true });
      const live = lstatSync(to, { bigint: true, throwIfNoEntry: false });
      const installed = slotFileIdentity(held);
      if (installed && live && held.dev === before.dev && held.ino === before.ino &&
          held.mtimeNs === before.mtimeNs && held.size === before.size && live.size === held.size &&
          slotFileIdentity(live) === installed) {
        moved = true;
        transferred({ ...witness, identity: installed });
        if (live.nlink !== 1n || held.nlink !== 1n) throw new Error("Unexpected link to installed texture");
      }
    }
    if (!moved) throw new Error("Published texture replaced");
  } finally { await pin?.close(); }
  // A writer may have recreated ready. Never unlink such a replacement.
  try {
    for (let dir = path.dirname(ready); dir !== metadata; dir = path.dirname(dir)) await rmdir(dir);
  } catch (cause) {
    throw new Error("Texture conflict retained at " + scratch, { cause });
  }
}

// Never replace a concurrent save. Rollback copies leave the original named
// in the backup for editors still holding its inode open.
async function installIntoEmptyPath(from: string, to: string, metadata: string,
  proofs: Map<string, SlotFileWitness>, published?: () => void, receipts?: StageReceipts): Promise<void> {
  if ((await lstat(from)).isFile()) {
    const proof = proofs.get(to);
    if (proof) {
      await installSlotCopy(from, to, proof, metadata, installed => {
        // Reverse installs also need a valid receipt if cleanup later fails.
        proofs.set(to, installed);
        published?.();
      });
    } else if (published && process.platform === "win32") {
      // The verified staging file is already an independent copy. Publish it
      // in one no-replace operation. A rollback must instead copy the backup
      // so that its original inode remains available to late writers.
      const staged = lstatSync(from, { bigint: true });
      const id = stageReceipt(staged);
      if (!id || (receipts && receipts.get(from) !== id)) throw new Error("Staged file changed before transfer");
      moveSlotExclusive(from, to);
      const landed = lstatSync(to, { bigint: true });
      if (!landed.isFile() || landed.dev !== staged.dev || landed.ino !== staged.ino || landed.nlink !== 1n) {
        throw new Error("Published file replaced during transfer");
      }
      receipts?.delete(from);
      published();
      return;
    } else {
      await copyFile(from, to, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
      published?.();
    }
    if (published) {
      if (proof && slotFileIdentity(await lstat(from, { bigint: true })) !== proof.identity) {
        throw new Error("Staged texture replaced during publication");
      }
      if (receipts) retireStageFile(receipts, from);
      else await rm(from);
    }
  } else {
    await renameWithWindowsRetry(from, to);
    published?.();
  }
}

/**
 * Prepare a reversible move list before modifying the live workspace. Keep directories containing
 * ignored descendants in place, so nested Git metadata and project metadata survive restoration.
 */
async function prepareRestoreMoves(target: string, staged: string, backup: string, unchanged: Set<string>,
  verified: SourceSnapshotManifest) {
  const backups: FileMove[] = [];
  const installs: FileMove[] = [];
  const retained = new Set<string>();
  // Windows denies a directory rename if an editor holds a descendant open.
  // Only keep directories present in the verified staging tree AND observed
  // as directories in the live walk. Type changes still displace the subtree.
  const stagedDirs = new Set<string>();
  if (process.platform === "win32") {
    for (const file of verified.files) {
      let dir = path.dirname(path.join(target, file.path));
      while (dir !== target && !stagedDirs.has(dir)) {
        stagedDirs.add(dir);
        dir = path.dirname(dir);
      }
    }
  }
  let displacedBytes = 0;

  async function inspectExisting(dir: string, depth: number): Promise<boolean> {
    const firstBackup = backups.length;
    let keepDir = stagedDirs.has(dir);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (isIgnoredSourceEntry(entry.name, depth)) {
        keepDir = true;
        continue;
      }
      const full = path.join(dir, entry.name);
      const st = await lstat(full, { bigint: true });
      if (!st.isFile() && !st.isDirectory()) {
        throw new SandboxViolationError(`Refusing to restore over symlink or special file: ${full}`);
      }
      if (st.isFile()) {
        if (unchanged.has(path.relative(target, full).split(path.sep).join("/"))) {
          retained.add(full);
          keepDir = true;
          continue;
        }
        displacedBytes += Math.max(4096, Number(st.size));
      }
      if (st.isDirectory() && await inspectExisting(full, depth + 1)) {
        keepDir = true;
      } else {
        backups.push({ from: full, to: path.join(backup, path.relative(target, full)),
          ...(st.isFile() ? { displacedFile: { dev: st.dev, ino: st.ino } } : {}) });
      }
    }
    if (keepDir) {
      retained.add(dir);
    } else if (depth !== 0) {
      // The entire subtree can be moved as a unit.
      backups.length = firstBackup;
    }
    return keepDir;
  }

  async function inspectReplacement(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (dir === staged && entry.name === ".pressmake") continue; // Private custody is rebound after installing the staged files.
      const from = path.join(dir, entry.name);
      const to = path.join(target, path.relative(staged, from));
      if (!retained.has(to)) {
        installs.push({ from, to });
      } else if (entry.isDirectory()) {
        await inspectReplacement(from);
      } else if (!unchanged.has(path.relative(target, to).split(path.sep).join("/"))) {
        throw new SandboxViolationError(`Cannot replace directory containing ignored files: ${to}`);
      }
    }
  }

  await inspectExisting(target, 0);
  await inspectReplacement(staged);
  for (const move of backups) await mkdir(path.dirname(move.to), { recursive: true });
  return { moves: [...backups, ...installs], displacedBytes };
}

/**
 * Local content-addressed store for immutable source snapshots, sealed artifacts, and playtest evidence.
 * Guarantees:
 * - Same-volume temp directory write + file/dir `fsync` + atomic `rename` publish (never exposes half-written objects)
 * - Never overwrites an already-sealed digest; validates manifest & actual disk bytes on reuse
 * - Sealing metadata lives outside user file trees (`sealed.json` / `source-manifest.json` siblings of `tree/` & `files/`)
 */
export class LocalCasStore {
  private readonly admissions = new WeakMap<HistoryAdmission, { metadata: string; bytes: number; destination?: string }>();
  readonly storeRoot: string;
  private canonicalStoreRoot?: string;
  readonly blobsDir: string;
  readonly sourcesDir: string;
  readonly artifactsDir: string;
  readonly evidenceDir: string;
  readonly stagingDir: string;
  readonly candidatesDir: string;
  readonly locksDir: string;

  constructor(storeRoot: string) {
    assertLocalNonNetworkRoot(storeRoot);
    this.storeRoot = path.resolve(storeRoot);
    this.blobsDir = path.join(this.storeRoot, "blobs");
    this.sourcesDir = path.join(this.storeRoot, "sources");
    this.artifactsDir = path.join(this.storeRoot, "artifacts");
    this.evidenceDir = path.join(this.storeRoot, "evidence");
    this.stagingDir = path.join(this.storeRoot, "staging");
    this.candidatesDir = path.join(this.storeRoot, "candidates");
    this.locksDir = path.join(this.storeRoot, "locks");
  }

  async init(): Promise<void> {
    await assertNoSymlinkPath(this.storeRoot, { leaf: "directory", allowMissing: true });
    await mkdir(this.storeRoot, { recursive: true });
    await assertNoSymlinkPath(this.storeRoot, { leaf: "directory" });
    this.canonicalStoreRoot = await realpath(this.storeRoot);
    assertLocalNonNetworkRoot(this.canonicalStoreRoot);
    await Promise.all(
      [
        this.blobsDir,
        this.sourcesDir,
        this.artifactsDir,
        this.evidenceDir,
        this.stagingDir,
        this.candidatesDir,
        this.locksDir,
      ].map(async (dir) => {
        const safe = await this.checkStorePath(dir, "directory", true);
        await mkdir(safe, { recursive: true });
        await assertNoSymlinkPath(safe, { leaf: "directory" });
      }),
    );
  }

  private blobPathFor(digestHex: string): string {
    if (!isValidSha256Hex(digestHex)) {
      throw new Error(`Invalid CAS blob digest: ${digestHex}`);
    }
    return path.join(this.blobsDir, digestHex.slice(0, 2), digestHex);
  }

  /**
   * Streaming blob publisher: stores immutable file content once under `blobs/<aa>/<sha256>`
   * without buffering large (>64 MiB) binary assets in memory, always verifying existing blobs
   * via streaming SHA-256 and self-healing corrupted same-length blobs atomically!
   */
  private async ensureBlobFromFile(
    digestHex: string,
    srcPath: string,
    expectedBytes: number,
    deferShardSync?: Set<string>,
  ): Promise<string> {
    const target = await this.checkStorePath(this.blobPathFor(digestHex), "file", true);
    const existingStat = await lstat(target).catch(() => null);
    if (existingStat && existingStat.isFile() && !existingStat.isSymbolicLink() && existingStat.size === expectedBytes) {
      const existing = await hashRegularFileStreamingNoFollow(target).catch(() => null);
      if (existing && existing.bytes === expectedBytes && existing.sha256Hex === digestHex) {
        return target;
      }
    }
    const shardDir = path.dirname(target);
    await mkdir(shardDir, { recursive: true });
    const tmp = path.join(shardDir, `.tmp-blob-${randomUUID()}`);
    try {
      await streamVerifiedCopyDurable(srcPath, tmp, digestHex, expectedBytes);
      try {
        await renameWithWindowsBackoff(tmp, target);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          (code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
          (await this.exists(target))
        ) {
          const existing = await sha256FileStreaming(target).catch(() => null);
          if (existing && existing.bytes === expectedBytes && existing.sha256Hex === digestHex) {
            await rm(tmp, { force: true }).catch(() => {});
            return target;
          }
          await rm(target, { force: true }).catch(() => {});
          await renameWithWindowsBackoff(tmp, target);
        } else {
          throw err;
        }
      }
      if (deferShardSync) {
        deferShardSync.add(shardDir);
      } else {
        await syncDir(shardDir);
      }
      return target;
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  private async checkBlobUnderSafeBlobsDir(
    safeBlobsDir: string,
    digestHex: string,
    verifiedShards: Map<string, Promise<string>>,
  ): Promise<{ blobPath: string; size: number }> {
    if (!isValidSha256Hex(digestHex)) {
      throw new Error(`Invalid CAS blob digest: ${digestHex}`);
    }
    const shard = digestHex.slice(0, 2);
    let shardPromise = verifiedShards.get(shard);
    if (!shardPromise) {
      const shardDir = path.join(safeBlobsDir, shard);
      shardPromise = (async () => {
        const st = await lstat(shardDir);
        if (st.isSymbolicLink()) {
          throw new SandboxViolationError(`Symlink ancestor forbidden (symlink/junction) at path segment: ${shardDir}`);
        }
        if (!st.isDirectory()) {
          throw new SandboxViolationError(`Expected directory at path segment: ${shardDir}`);
        }
        return shardDir;
      })();
      shardPromise.catch((err: unknown) => {
        // Attach a rejection handler so parallel waiters failing earlier never trigger unhandledRejection,
        // while keeping the failure observable via structured diagnostics.
        console.warn("[cas-store] CAS blob shard check failed", {
          shard,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      verifiedShards.set(shard, shardPromise);
    }
    const shardDir = await shardPromise;
    const blobPath = path.join(shardDir, digestHex);
    const st = await lstat(blobPath);
    if (st.isSymbolicLink()) {
      throw new SandboxViolationError(`Symlink/junction forbidden at path segment: ${blobPath}`);
    }
    if (!st.isFile()) {
      throw new SandboxViolationError(`Expected file at path segment: ${blobPath}`);
    }
    return { blobPath, size: st.size };
  }

  private async verifyBlobUnderSafeBlobsDir(
    safeBlobsDir: string,
    verifiedShards: Map<string, Promise<string>>,
    digestHex: string,
    expectedBytes: number,
    label: string,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    const { blobPath, size } = await this.checkBlobUnderSafeBlobsDir(safeBlobsDir, digestHex, verifiedShards);
    if (size !== expectedBytes) {
      throw new Error(`CAS blob size mismatch for ${label} (${digestHex})`);
    }
    const actual = await sha256FileStreaming(blobPath, signal);
    if (actual.bytes !== expectedBytes || actual.sha256Hex !== digestHex) {
      throw new Error(`CAS blob integrity mismatch for ${label} (${digestHex})`);
    }
    return blobPath;
  }

  private async readVerifiedBlob(
    digestHex: string,
    expectedBytes: number,
    label: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const target = await this.checkStorePath(this.blobPathFor(digestHex), "file");
    return this.readVerifiedSourceBytes(target, digestHex, expectedBytes, label, maxBytes);
  }

  private async readVerifiedSourceBytes(
    file: string,
    digestHex: string,
    expectedBytes: number,
    label: string,
    maxBytes: number,
  ): Promise<Buffer> {
    if (expectedBytes > maxBytes) throw new Error(`Source file exceeds read limit (${maxBytes} bytes): ${label}`);
    // Read through one verified handle. Bound growth before hashing the exact bytes returned.
    const bytes = await readRegularFileBounded(file, expectedBytes);
    if (bytes.byteLength !== expectedBytes || sha256Hex(bytes) !== digestHex) {
      throw new Error(`Source file integrity mismatch for ${label} (${digestHex})`);
    }
    return bytes;
  }

  private async linkBlobIntoArtifact(blobPath: string, destPath: string, skipMkdir = false): Promise<void> {
    if (!skipMkdir) {
      await mkdir(path.dirname(destPath), { recursive: true });
    }
    try {
      await link(blobPath, destPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EXDEV" || code === "EPERM" || code === "EACCES" || code === "EMLINK" || code === "ENOTSUP") {
        await pipeline(createReadStream(blobPath), createWriteStream(destPath, { mode: 0o644 }));
        return;
      }
      throw err;
    }
  }

  private async checkStorePath(
    target: string,
    leaf: "file" | "directory",
    allowMissing = false,
  ): Promise<string> {
    const canonicalRoot = this.canonicalStoreRoot ?? this.storeRoot;
    const relativeChild = (root: string): string | undefined => {
      const rel = path.relative(root, target);
      if (!rel || isOutsideRoot(rel)) {
        return undefined;
      }
      return rel;
    };
    // Paths from directory fields use the configured root. Children of checked paths are
    // already real paths, which differ on macOS under /var/folders and /var/tmp.
    const rel = relativeChild(canonicalRoot) ?? relativeChild(this.storeRoot);
    if (!rel) {
      throw new SandboxViolationError(`Path escapes CAS store root: ${target}`);
    }
    const canonical = path.join(canonicalRoot, rel);
    await assertNoSymlinkPath(canonical, { leaf, allowMissing });
    return canonical;
  }

  private async readWorkspaceSourceManifest(workspaceDir: string, signal?: AbortSignal,
    includeDisplacedFiles = false): Promise<SourceSnapshotManifest> {
    // An ignored file created inside a directory after the restore plan was made
    // is user data too. Include it when verifying the actual displaced subtree.
    const relFiles = includeDisplacedFiles ? await collectTrackedFilesStrict(workspaceDir, false, signal)
      : await listTrackedSourceFiles(workspaceDir, signal);
    // Keep canonical path order and bound file descriptors while hashing the live tree.
    const files = await runBoundedParallel(
      relFiles,
      IO_CONCURRENCY,
      async (rel) => {
        const hash = await hashRegularFileStreamingNoFollow(path.join(workspaceDir, rel), signal, {
          useStatCache: true,
        });
        return { path: rel, ...hash };
      },
      signal,
    );
    return { schemaVersion: 1, files, ...slotOwnershipFields(await readOwnedSlotFiles(workspaceDir), files) };
  }

  /** Computes the canonical sourceRev via streaming SHA-256. */
  async computeSourceDigest(workspaceDir: string, signal?: AbortSignal): Promise<string> {
    return sha256Hex(canonicalJson(await this.readWorkspaceSourceManifest(workspaceDir, signal)));
  }

  async getWorkspaceSourceChanges(
    workspaceDir: string, expectedSourceRev: string, signal?: AbortSignal,
  ): Promise<{ changedFiles: string[]; changedFileCount: number } | null> {
    const active = await this.readWorkspaceSourceManifest(workspaceDir, signal);
    if (sha256Hex(canonicalJson(active)) === expectedSourceRev) {
      return null;
    }
    const { manifest: expected } = await this.readSourceManifest(expectedSourceRev);
    const changes = listChangedSourceEntries(sourceFileViews(expected), sourceFileViews(active));
    return { changedFiles: changes.slice(0, MAX_WORKSPACE_CONFLICT_FILES), changedFileCount: changes.length };
  }

  /**
   * Verifies that a build staging directory matches `expectedSourceRev` byte-for-byte!
   */
  async verifyWorkspaceMatchesSourceRev(
    workspaceDir: string,
    expectedSourceRev: string,
  ): Promise<void> {
    const actual = await this.computeSourceDigest(workspaceDir);
    if (actual !== expectedSourceRev) {
      throw new Error(
        `Staging directory mutated during validate/build: actual=${actual}, expected=${expectedSourceRev}`,
      );
    }
  }

  /**
   * Snapshots tracked workspace source files into an immutable content-addressed directory
   * keyed by `sourceRev` via streaming SHA-256 & streaming blob dedup (handles >64 MiB .glb/.blend cleanly!).
   */
  async snapshotSource(workspaceDir: string, signal?: AbortSignal, publication?: PublicationInput): Promise<{ sourceRev: string; fileCount: number }> {
    const relFiles = await collectTrackedFilesStrict(workspaceDir, true, signal);
    assertNoCaseEquivalentPaths(relFiles);
    const index = await runBoundedParallel(
      relFiles,
      IO_CONCURRENCY,
      async (rel) => {
        const fullPath = path.join(workspaceDir, rel);
        const { sha256Hex: digest, bytes } = await hashRegularFileStreamingNoFollow(fullPath, signal, {
          useStatCache: true,
        });
        return { path: rel, sha256Hex: digest, bytes };
      },
      signal,
    );

    const uniqueBlobs: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
    const seenBlobDigests = new Set<string>();
    for (const entry of index) {
      if (!seenBlobDigests.has(entry.sha256Hex)) {
        seenBlobDigests.add(entry.sha256Hex);
        uniqueBlobs.push(entry);
      }
    }

    const manifestObj: SourceSnapshotManifest = { schemaVersion: 1, files: index, ...slotOwnershipFields(await readOwnedSlotFiles(workspaceDir), index) };
    // Advisory rejection before writing candidate blobs or building. The
    // publication lock always performs the authoritative second check.
    if (publication) {
      const { manifest: published } = await this.readSourceManifest(publication.publishedSourceRev);
      const live = publication.expectedDisplacedSourceRev;
      const before = !live ? manifestObj : live === publication.publishedSourceRev
        ? published : (await this.readSourceManifest(live)).manifest;
      const { bytes } = planDisplacement(before, manifestObj, published);
      if (bytes) await checkHistoryCapacity(path.join(publication.workspaceDir, ".pressmake"), "workspace", bytes);
    }
    const manifestBytes = Buffer.from(canonicalJson(manifestObj), "utf8");
    const sourceRev = sha256Hex(manifestBytes);
    const destDir = await this.checkStorePath(path.join(this.sourcesDir, sourceRev), "directory", true);

    const sourcesDir = path.dirname(destDir);

    // If destination already exists, verify integrity AND self-heal any corrupted blobs directly from workspace files!
    if (await this.exists(destDir)) {
      try {
        await this.verifySealedSource(sourceRev, signal);
      } catch {
        signal?.throwIfAborted();
        const touchedShards = new Set<string>();
        await runBoundedParallel(uniqueBlobs, IO_CONCURRENCY, async (entry) => {
          await this.ensureBlobFromFile(
            entry.sha256Hex,
            path.join(workspaceDir, entry.path),
            entry.bytes,
            touchedShards,
          );
        }, signal);
        await runBoundedParallel([...touchedShards], IO_CONCURRENCY, (dir) => syncDir(dir));
        await this.verifySealedSource(sourceRev, signal);
      }
      await syncDir(sourcesDir);
      return { sourceRev, fileCount: relFiles.length };
    }

    // Persist every unique file ONCE into `blobs/<aa>/<sha256>` via streaming O(1) memory copy!
    const touchedShards = new Set<string>();
    await runBoundedParallel(uniqueBlobs, IO_CONCURRENCY, async (entry) => {
      await this.ensureBlobFromFile(
        entry.sha256Hex,
        path.join(workspaceDir, entry.path),
        entry.bytes,
        touchedShards,
      );
    }, signal);
    await runBoundedParallel([...touchedShards], IO_CONCURRENCY, (dir) => syncDir(dir));

    await mkdir(sourcesDir, { recursive: true });
    const tmpDir = path.join(sourcesDir, `.tmp-src-${randomUUID()}`);
    try {
      await mkdir(tmpDir, { recursive: true });
      await writeFileDurable(path.join(tmpDir, "source-manifest.json"), manifestBytes);
      await writeFileDurable(
        path.join(tmpDir, "sealed.json"),
        canonicalJson({ schemaVersion: 2, storageMode: "blobs", sourceRev }),
      );
      await syncDirTree(tmpDir);
      signal?.throwIfAborted();

      const maxPublishAttempts = process.platform === "win32" ? 5 : 1;
      let publishDelayMs = 25;
      for (let attempt = 1; attempt <= maxPublishAttempts; attempt++) {
        try {
          await rename(tmpDir, destDir);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (
            (code === "EEXIST" ||
              code === "ENOTEMPTY" ||
              code === "EPERM" ||
              code === "EACCES" ||
              code === "EBUSY") &&
            (await this.exists(destDir))
          ) {
            await rm(tmpDir, { recursive: true, force: true });
            await this.verifySealedSource(sourceRev);
            break;
          }
          const retryableWinLock =
            process.platform === "win32" &&
            (code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
            attempt < maxPublishAttempts;
          if (retryableWinLock) {
            await new Promise((r) => setTimeout(r, publishDelayMs));
            publishDelayMs *= 2;
            continue;
          }
          throw err;
        }
      }
      await syncDir(sourcesDir);
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return { sourceRev, fileCount: relFiles.length };
  }

  private async readSourceManifest(sourceRev: string): Promise<{
    manifest: SourceSnapshotManifest;
    isBlobBacked: boolean;
  }> {
    if (!isValidSha256Hex(sourceRev)) throw new Error(`Invalid source revision digest: ${sourceRev}`);
    const srcDir = path.join(this.sourcesDir, sourceRev);
    const sealedPath = await this.checkStorePath(path.join(srcDir, "sealed.json"), "file");
    const sealedRaw = await readFile(sealedPath, "utf8");
    const sealed = JSON.parse(sealedRaw) as {
      schemaVersion?: number;
      storageMode?: string;
      sourceRev?: string;
    };
    const isBlobBacked = sealed.schemaVersion === 2 && sealed.storageMode === "blobs";
    if ((!isBlobBacked && sealed.schemaVersion !== 1) || sealed.sourceRev !== sourceRev) {
      throw new Error(`Corrupted sealed.json for sourceRev ${sourceRev}`);
    }

    const manifestPath = await this.checkStorePath(path.join(srcDir, "source-manifest.json"), "file");
    const manifestRaw = await readFile(manifestPath, "utf8");
    const manifest = parseSourceSnapshotManifest(manifestRaw, sourceRev);
    return { manifest, isBlobBacked };
  }

  /** Opens a verified manifest for bounded reads of selected files without hashing unrelated blobs. */
  async openSourceSnapshot(sourceRev: string): Promise<VerifiedSourceSnapshot> {
    const { manifest, isBlobBacked } = await this.readSourceManifest(sourceRev);
    return this.sourceSnapshotReader(sourceRev, manifest, isBlobBacked);
  }

  private sourceSnapshotReader(
    sourceRev: string,
    manifest: SourceSnapshotManifest,
    isBlobBacked: boolean,
  ): VerifiedSourceSnapshot {
    const files = sourceFileViews(manifest).map((entry) => Object.freeze(entry));
    const byPath = new Map(files.map((entry) => [entry.path, entry]));
    return {
      files: Object.freeze(files),
      readFile: async (relPath, maxBytes) => {
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid file read limit");
        const entry = byPath.get(assertSafeRelativePosixPath(relPath));
        return entry ? this.readSourceEntryBytes(sourceRev, isBlobBacked, entry, maxBytes) : null;
      },
    };
  }

  /** Verifies every file byte, manifest hash, and exact file set of a sealed source snapshot. */
  async verifySealedSource(sourceRev: string, signal?: AbortSignal): Promise<SourceSnapshotManifest> {
    signal?.throwIfAborted();
    const { manifest, isBlobBacked } = await this.readSourceManifest(sourceRev);
    if (isBlobBacked) {
      const safeBlobsDir = await this.checkStorePath(this.blobsDir, "directory");
      const verifiedShards = new Map<string, Promise<string>>();
      const uniqueEntries: SourceSnapshotManifest["files"] = [];
      const seenKeys = new Set<string>();
      for (const entry of manifest.files) {
        const key = `${entry.sha256Hex}:${entry.bytes}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          uniqueEntries.push(entry);
        }
      }
      await runBoundedParallel(
        uniqueEntries,
        IO_CONCURRENCY,
        async (entry) => {
          await this.verifyBlobUnderSafeBlobsDir(
            safeBlobsDir,
            verifiedShards,
            entry.sha256Hex,
            entry.bytes,
            `${sourceRev}:${entry.path}`,
            signal,
          );
        },
        signal,
      );
      verifiedManifestBlobMode.set(manifest, true);
      return manifest;
    }

    const treeDir = path.join(this.sourcesDir, sourceRev, "tree");
    const safeTree = await this.checkStorePath(treeDir, "directory");
    const diskFiles = await collectTrackedFilesStrict(safeTree, false, signal);
    if (diskFiles.length !== manifest.files.length) {
      throw new Error(
        `Source snapshot file count mismatch for ${sourceRev}: disk=${diskFiles.length}, manifest=${manifest.files.length}`,
      );
    }

    const diskSet = new Set(diskFiles);
    for (const entry of manifest.files) {
      if (!diskSet.has(entry.path)) {
        throw new Error(`Source snapshot missing file ${entry.path} in ${sourceRev}`);
      }
    }

    await runBoundedParallel(
      manifest.files,
      IO_CONCURRENCY,
      async (entry) => {
        signal?.throwIfAborted();
        const checked = await this.checkStorePath(path.join(treeDir, entry.path), "file");
        const actual = await sha256FileStreaming(checked, signal);
        if (actual.bytes !== entry.bytes || actual.sha256Hex !== entry.sha256Hex) {
          throw new Error(`Source snapshot integrity mismatch for ${entry.path} in ${sourceRev}`);
        }
      },
      signal,
    );

    verifiedManifestBlobMode.set(manifest, false);
    return manifest;
  }

  /**
   * Pre-commit recoverability gate: verifies that `sourceRev` and EVERY referenced blob/entry
   * is intact on disk and materializable before SQLite commits a new revision pointer!
   */
  async assertSourceRecoverable(sourceRev: string): Promise<void> {
    await this.verifySealedSource(sourceRev);
  }

  private async isBlobBackedSource(sourceRev: string): Promise<boolean> {
    const sealedPath = await this.checkStorePath(path.join(this.sourcesDir, sourceRev, "sealed.json"), "file");
    const sealed = JSON.parse(await readFile(sealedPath, "utf8")) as {
      schemaVersion?: number;
      storageMode?: string;
    };
    return sealed.schemaVersion === 2 && sealed.storageMode === "blobs";
  }

  private async readSourceEntryBytes(
    sourceRev: string,
    isBlobBacked: boolean,
    entry: { path: string; sha256Hex: string; bytes: number },
    maxBytes: number,
  ): Promise<Buffer> {
    const label = `${sourceRev}:${entry.path}`;
    if (isBlobBacked) {
      return this.readVerifiedBlob(entry.sha256Hex, entry.bytes, label, maxBytes);
    }
    const file = await this.checkStorePath(
      path.join(this.sourcesDir, sourceRev, "tree", entry.path),
      "file",
    );
    return this.readVerifiedSourceBytes(file, entry.sha256Hex, entry.bytes, label, maxBytes);
  }

  /**
   * Safely reads a single UTF-8 file from a verified sealed `sourceRev` snapshot (or returns null if absent).
   * Verifies `sealed.json`, `source-manifest.json` SHA-256 === `sourceRev`, and ONLY the target entry's bytes.
   */
  async readSourceFile(sourceRev: string, relPath: string): Promise<string | null> {
    const safe = assertSafeRelativePosixPath(relPath);
    const { manifest, isBlobBacked } = await this.readSourceManifest(sourceRev);
    const entry = manifest.files.find((f) => f.path === safe);
    if (!entry) {
      return null;
    }
    const buf = await this.readSourceEntryBytes(sourceRev, isBlobBacked, entry, MAX_SOURCE_TEXT_BYTES);
    return buf.toString("utf8");
  }

  private async materializeSource(
    sourceRev: string,
    manifest: SourceSnapshotManifest,
    target: string,
    signal?: AbortSignal,
    isBlobBackedHint?: boolean,
    receipts?: StageReceipts,
  ): Promise<"cow" | "copy"> {
    signal?.throwIfAborted();
    const relPaths = manifest.files.map((entry) => entry.path);
    assertNoCaseEquivalentPaths(relPaths);

    const blobBacked =
      isBlobBackedHint ?? verifiedManifestBlobMode.get(manifest) ?? await this.isBlobBackedSource(sourceRev);
    const canonicalTarget = await verifyCanonicalWorkspaceRoot(target);
    await ensureUniqueParentDirsNoSymlink(canonicalTarget, relPaths, signal);

    const safeBlobsDir = blobBacked ? await this.checkStorePath(this.blobsDir, "directory") : undefined;
    const safeTreeDir = blobBacked
      ? undefined
      : await this.checkStorePath(path.join(this.sourcesDir, sourceRev, "tree"), "directory");
    const verifiedShards = new Map<string, Promise<string>>();
    const destVolumeHint = await probeDarwinVolumeHint(canonicalTarget);

    let mode: "cow" | "copy" = "copy";
    const owned = new Map(manifest.ownedSlotVersions?.map(r => [r.path, r]));
    const copied: SlotFileWitness[] = [];
    const copyEntry = async (entry: SourceSnapshotManifest["files"][number]): Promise<void> => {
      signal?.throwIfAborted();
      const dest = path.join(canonicalTarget, entry.path);
      const src = blobBacked
        ? (await this.checkBlobUnderSafeBlobsDir(safeBlobsDir!, entry.sha256Hex, verifiedShards)).blobPath
        : await this.checkStorePath(path.join(safeTreeDir!, entry.path), "file");
      const copy = (file: string) => copyFileCowOrStream(src, file, entry.bytes, {
        skipMkdir: true,
        destVolumeHint,
      });
      const record = owned.get(entry.path);
      const entryWitness: SlotFileWitness[] = [];
      const entryMode = record ? await copyOwnedSlotFile(dest, record, copy, entryWitness) : await copy(dest);
      copied.push(...entryWitness);
      recordStageFile(receipts, dest, record ? entryWitness : undefined);
      if (entryMode === "cow") mode = "cow";
    };

    if (process.platform === "darwin") {
      const cowEntries = manifest.files.filter((entry) => entry.bytes >= DARWIN_COW_MIN_BYTES);
      const copyEntries = manifest.files.filter((entry) => entry.bytes < DARWIN_COW_MIN_BYTES);
      await runBoundedParallel(copyEntries, IO_CONCURRENCY, copyEntry, signal);
      await runBoundedParallel(cowEntries, DARWIN_COW_CONCURRENCY, copyEntry, signal);
    } else {
      await runBoundedParallel(manifest.files, IO_CONCURRENCY, copyEntry, signal);
    }
    signal?.throwIfAborted();
    await bindSlotWitnesses(canonicalTarget, copied);
    if (copied.length) recordStageFile(receipts, path.join(canonicalTarget, ".pressmake", SLOT_CUSTODY_FILE));
    return mode;
  }

  private async displacementBytes(before: string, sourceRev: string) {
    if (before === sourceRev) return 0;
    const original = await this.readSourceManifest(before);
    const target = await this.readSourceManifest(sourceRev);
    return planDisplacement(original.manifest, target.manifest).bytes;
  }

  async preflightRollback(workspaceDir: string, before: string, sourceRev: string) {
    const bytes = await this.displacementBytes(before, sourceRev);
    if (bytes) await checkHistoryCapacity(path.join(workspaceDir, ".pressmake"), "workspace", bytes);
  }

  /** Caller holds the publication lock and has just verified the live source. */
  async admitWorkspaceHistory(workspaceDir: string, before: string, sourceRev: string): Promise<HistoryAdmission> {
    const metadata = path.join(await realpath(workspaceDir), ".pressmake");
    const bytes = await this.displacementBytes(before, sourceRev);
    const destination = bytes ? await previousFileDestination(metadata, "workspace", bytes) : undefined;
    const receipt = Object.freeze({ before, sourceRev });
    this.admissions.set(receipt, { metadata, bytes, ...(destination ? { destination } : {}) });
    return receipt;
  }

  /** Verify the full seal, then stage and verify just the files to install before moving live files. */
  async restoreSource(
    sourceRev: string,
    targetWorkspaceDir: string,
    options?: {
      beforeApply: () => Promise<void>;
      /** Private changesets remain reversible until every write has completed under the same lease. */
      assertCurrent?: () => void;
      retainBackup?: boolean;
      /** Expected source before publication, used to verify the bytes actually displaced. */
      expectedDisplacedSourceRev?: string;
      /** Last published source when the captured workspace contains manual edits. */
      publishedSourceRev?: string;
      admission?: HistoryAdmission;
      /** The caller has proved the two sealed manifests differ only in this file. */
      designConstraintsOnly?: true;
    },
  ): Promise<string | undefined> {
    const manifest = await this.verifySealedSource(sourceRev);
    await assertNoSymlinkPath(targetWorkspaceDir, { leaf: "directory", allowMissing: true });
    await mkdir(targetWorkspaceDir, { recursive: true });
    const canonicalTarget = await realpath(targetWorkspaceDir);
    const metadata = path.join(canonicalTarget, ".pressmake");
    const createdMetadata = await mkdir(metadata, { recursive: true });
    await assertNoSymlinkPath(metadata, { leaf: "directory" });

    const receipts: StageReceipts | undefined = !options?.designConstraintsOnly &&
      (manifest.ownedSlotVersions?.length || (await readOwnedSlotFiles(canonicalTarget)).length)
      ? new Map() : undefined;
    const transaction = await mkdtemp(path.join(metadata, "restore-"));
    const staged = path.join(transaction, "work");
    const backup = path.join(transaction, "backup");
    const applied: FileMove[] = [];
    const originals = new Map<string, SlotFileWitness>();
    let preserveBackup = false;
    let failure: unknown;
    let unsupported = false;
    const relativeBackup = path.relative(canonicalTarget, backup).split(path.sep).join("/");
    let retainedArchive: string | undefined;
    let expectedBackup = options?.expectedDisplacedSourceRev;
    let expectedConstraintsHash: string | undefined;
    let displacedBytes = 0;
    try {
      if (receipts) {
        try { await checkStageTransfer(transaction, receipts); }
        catch (cause) {
          unsupported = true;
          throw new Error("Exclusive texture transfer unavailable. Recovery files at " + transaction, { cause });
        }
      }
      await mkdir(staged);
      let witnessed: SlotFileWitness[] = [];
      let moves: FileMove[];
      if (options?.designConstraintsOnly) {
        const entry = manifest.files.find((file) => file.path === "design-constraints.json");
        if (!entry) throw new Error("Design constraints are missing from the sealed update");
        const replacement = path.join(staged, entry.path);
        await this.materializeSource(
          sourceRev,
          { ...manifest, files: [entry] },
          staged,
          undefined,
          verifiedManifestBlobMode.get(manifest),
        );
        const actual = await hashRegularFileStreamingNoFollow(replacement);
        if (actual.sha256Hex !== entry.sha256Hex || actual.bytes !== entry.bytes) {
          throw new Error("Staged design constraints do not match the sealed update");
        }
        await mkdir(backup);
        const destination = path.join(canonicalTarget, entry.path);
        const original = await lstat(destination, { bigint: true });
        if (!original.isFile()) throw new SandboxViolationError("Expected a regular design constraints file");
        displacedBytes = Math.max(4096, Number(original.size));
        if (options.expectedDisplacedSourceRev) {
          const { manifest: before } = await this.readSourceManifest(options.expectedDisplacedSourceRev);
          expectedConstraintsHash = before.files.find((file) => file.path === entry.path)?.sha256Hex;
          if (!expectedConstraintsHash) throw new Error("Missing original design constraints");
        }
        moves = expectedConstraintsHash === entry.sha256Hex ? [] : [
          { from: destination, to: path.join(backup, entry.path),
            displacedFile: { dev: original.dev, ino: original.ino } },
          { from: replacement, to: destination },
        ];
      } else {
        // Keep the live inode for every unchanged path. Materializing those
        // files only to retire them can require a native move per file when
        // the project has managed textures. beforeApply still guards the
        // live input, and the installed workspace must match the full seal.
        let unchanged = new Set<string>();
        if (expectedBackup && !options?.retainBackup) {
          const { manifest: before } = await this.readSourceManifest(expectedBackup);
          const prior = options?.publishedSourceRev && options.publishedSourceRev !== expectedBackup
            ? (await this.readSourceManifest(options.publishedSourceRev)).manifest : undefined;
          const plan = planDisplacement(before, manifest, prior);
          unchanged = plan.unchanged;
          expectedBackup = plan.digest;
        }
        let replacement = manifest;
        if (unchanged.size) {
          assertNoCaseEquivalentPaths(manifest.files.map(file => file.path));
          const owned = manifest.ownedSlotVersions?.filter(file => !unchanged.has(file.path));
          replacement = {
            schemaVersion: 1,
            files: manifest.files.filter(file => !unchanged.has(file.path)),
            ...(owned?.length ? { ownedSlotVersions: owned } : {}),
          };
        }
        await this.materializeSource(sourceRev, replacement, staged, undefined, verifiedManifestBlobMode.get(manifest), receipts);
        await this.verifyWorkspaceMatchesSourceRev(staged,
          replacement === manifest ? sourceRev : sha256Hex(canonicalJson(replacement)));
        witnessed = await readOwnedSlotFiles(staged);
        ({ moves, displacedBytes } = await prepareRestoreMoves(canonicalTarget, staged, backup, unchanged, manifest));
      }
      const displaces = moves.some(move => move.to.startsWith(backup + path.sep));
      let previous: string | undefined;
      if (options?.admission) {
        const receipt = options.admission;
        const admitted = this.admissions.get(receipt);
        this.admissions.delete(receipt);
        if (!admitted || admitted.metadata !== metadata || receipt.sourceRev !== sourceRev ||
            receipt.before !== options.expectedDisplacedSourceRev || admitted.bytes !== displacedBytes) {
          throw new Error("Workspace changed after history admission. External edits remain in place.");
        }
        previous = admitted.destination;
      } else if (displaces && displacedBytes && !options?.retainBackup) {
        previous = await previousFileDestination(metadata, "workspace", displacedBytes);
      }
      const installed = new Map(witnessed.map(w => [path.join(canonicalTarget, w.path), w]));
      if (displaces && !options?.designConstraintsOnly) {
        for (const w of await readOwnedSlotFiles(canonicalTarget)) originals.set(path.join(canonicalTarget, w.path), w);
      }
      await options?.beforeApply();
      for (const move of moves) {
        await assertNoSymlinkPath(move.from);
        await assertNoSymlinkPath(path.dirname(move.to), { leaf: "directory" });
        // Refuse to overwrite an ignored entry, case alias or a concurrently created path.
        const occupied = await lstat(move.to).catch((err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return null;
          throw err;
        });
        if (occupied) {
          throw new SandboxViolationError(`Restore destination already exists: ${move.to}`);
        }
        options?.assertCurrent?.();
        if (move.from.startsWith(staged + path.sep)) {
          await installIntoEmptyPath(move.from, move.to, metadata, installed, () => applied.push(move), receipts);
        } else {
          // Move the live inode intact, including any edit saved after verification.
          // Assume it may have moved even if the filesystem reports an error.
          preserveBackup = true;
          if (process.platform === "win32" && move.displacedFile) moveSlotExclusive(move.from, move.to);
          else await renameWithWindowsRetry(move.from, move.to);
          applied.push(move);
        }
      }
      await bindSlotWitnesses(canonicalTarget, [...installed.values()]);
      // Keep the moves reversible until the entire installed generation verifies.
      await this.verifyWorkspaceMatchesSourceRev(canonicalTarget, sourceRev);
      options?.assertCurrent?.();
      if (displaces) {
        // A matching digest classifies the receipt, never permission to unlink
        // an editor's old inode. A failed archive move leaves the original
        // restore transaction discoverable, even if the install succeeded.
        preserveBackup = true;
        if (options?.retainBackup) return relativeBackup;
        if (expectedBackup) {
          const conflict = expectedConstraintsHash !== undefined
            ? (await hashRegularFileStreamingNoFollow(path.join(backup, "design-constraints.json"))).sha256Hex !== expectedConstraintsHash
            : sha256Hex(canonicalJson(await this.readWorkspaceSourceManifest(backup, undefined, true))) !== expectedBackup;
          if (conflict) return relativeBackup;
        }
        // Empty directories are outside the source manifest. Retain anything
        // unexpectedly written there, without charging for an empty tree.
        if (!previous) {
          if (!expectedBackup || displacedBytes) return relativeBackup;
          // Only remove empty directories. A concurrently created file must
          // leave the transaction visible, even after the manifest check.
          try {
            const pruneEmpty = async (dir: string): Promise<void> => {
              for (const item of await readdir(dir, { withFileTypes: true })) {
                if (!item.isDirectory()) throw new Error("New file in displaced directory");
                await pruneEmpty(path.join(dir, item.name));
              }
              await rmdir(dir);
            };
            await pruneEmpty(backup);
          } catch { return relativeBackup; }
          preserveBackup = false;
          return;
        }
        try {
          // Admission covers the actual displacement, including ordinary
          // source files in projects with no managed texture receipts.
          const displaced = applied.filter(move => move.to.startsWith(backup + path.sep));
          const only = displaced.length === 1 ? displaced[0] : undefined;
          const singleFile = only?.displacedFile ? { path: only.to, ...only.displacedFile } : undefined;
          const archive = await archiveWorkspaceBackup(backup, previous, singleFile);
          if (!archive) return relativeBackup;
          retainedArchive = path.relative(canonicalTarget, archive.path).split(path.sep).join("/");
          preserveBackup = !!lstatSync(backup, { throwIfNoEntry: false });
          if (archive.interrupted || preserveBackup) return retainedArchive;
        } catch {
          return retainedArchive ?? relativeBackup;
        }
      }
    } catch (err) {
      failure = err;
      const rollbackErrors: unknown[] = [];
      for (const move of applied.reverse()) {
        try {
          // Keep any already-installed replacement moved back into staging: an
          // external writer may have saved new bytes there before the failure.
          await assertNoSymlinkPath(path.dirname(move.from), { leaf: "directory" });
          await assertNoSymlinkPath(move.to);
          if (move.from.startsWith(staged + path.sep)) {
            preserveBackup = true;
            // Cleanup may have failed after publication. Never overwrite a
            // remaining staged file or an editor's replacement during rollback.
            const retained = lstatSync(move.from, { throwIfNoEntry: false })
              ? path.join(await mkdtemp(path.join(transaction, "conflict-")), "installed") : move.from;
            if ((receipts || process.platform === "win32") && (await lstat(move.to)).isFile()) moveSlotExclusive(move.to, retained);
            else await renameWithWindowsRetry(move.to, retained);
          } else {
            await installIntoEmptyPath(move.to, move.from, metadata, originals);
          }
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (applied.length && originals.size) {
        try { await bindSlotWitnesses(canonicalTarget, [...originals.values()]); }
        catch (rollbackError) { rollbackErrors.push(rollbackError); }
      }
      if (rollbackErrors.length) {
        preserveBackup = true;
        throw new AggregateError([err, ...rollbackErrors], `Restore interrupted. Workspace backup retained at ${backup}`);
      }
      if (preserveBackup) throw new Error(`Restore interrupted. Files retained at ${transaction}`, { cause: err });
      throw err;
    } finally {
      if (!preserveBackup && !unsupported) {
        if (receipts) {
          try { await retireRestoreWork(transaction, receipts); }
          catch (cleanupError) {
            if (failure) throw new AggregateError([failure, cleanupError], "Restore conflict retained at " + transaction);
            return path.posix.dirname(relativeBackup);
          }
        } else await rm(transaction, { recursive: true, force: true }).catch(() => {});
        if (createdMetadata) await rmdir(createdMetadata).catch(() => {});
      }
    }
  }

  /**
   * Creates an isolated staging/candidate working copy directly from an immutable sealed `sourceRev`
   * using APFS CoW cloning when supported. When `opts.externalBaseDir` is supplied (outside `.pressmake/`
   * and outside shared `/tmp`), materializes the candidate ONCE with a sibling private `tmp/` so Codex
   * can edit directly in place with ZERO double-copy overhead!
   */
  async createIsolatedStagingFromSourceRev(
    sourceRev: string,
    opts?: { externalBaseDir?: string; signal?: AbortSignal },
  ): Promise<{
    stagingWorkspace: string;
    stagingOutDir: string;
    privateTmpDir: string;
    materializationMode: "cow" | "copy";
    cleanup: () => Promise<void>;
  }> {
    const manifest = await this.verifySealedSource(sourceRev, opts?.signal);
    const id = randomUUID();
    let base: string;
    if (opts?.externalBaseDir) {
      const extRoot = path.resolve(opts.externalBaseDir);
      assertLocalNonNetworkRoot(extRoot);
      await assertNoSymlinkPath(extRoot, { leaf: "directory", allowMissing: true });
      const relativeToStore = path.relative(await realpath(this.storeRoot), extRoot);
      if (!relativeToStore || !isOutsideRoot(relativeToStore)) {
        throw new Error("External staging must be outside the CAS store");
      }
      await mkdir(extRoot, { recursive: true });
      base = path.join(await realpath(extRoot), `run-${process.pid}-${id}`);
    } else {
      base = await this.checkStorePath(path.join(this.stagingDir, `build-${id}`), "directory", true);
    }
    const stagingWorkspace = path.join(base, "work");
    const stagingOutDir = path.join(base, "out");
    const privateTmpDir = path.join(base, "tmp");
    let materializationMode: "cow" | "copy";
    try {
      opts?.signal?.throwIfAborted();
      await mkdir(base, { recursive: true, mode: 0o700 });
      await mkdir(stagingWorkspace);
      await mkdir(stagingOutDir);
      await mkdir(privateTmpDir, { mode: 0o700 });
      materializationMode = await this.materializeSource(sourceRev, manifest, stagingWorkspace, opts?.signal);
    } catch (err) {
      await rm(base, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return {
      stagingWorkspace,
      stagingOutDir,
      privateTmpDir,
      materializationMode,
      cleanup: async () => {
        await rm(base, { recursive: true, force: true });
      },
    };
  }

  /**
   * Creates an isolated staging copy directly from a live workspace (convenience helper for CLI builds).
   */
  async createIsolatedStaging(workspaceDir: string): Promise<{
    stagingWorkspace: string;
    stagingOutDir: string;
    cleanup: () => Promise<void>;
  }> {
    const { sourceRev } = await this.snapshotSource(workspaceDir);
    return this.createIsolatedStagingFromSourceRev(sourceRev);
  }

  /**
   * Builds a normalized ArtifactManifest from a build output directory and atomically seals
   * all files into `artifacts/<digest>/` via same-volume `tmpDir -> fsync -> rename`.
   */
  async sealBuiltOutput(params: {
    rawOutDir: string;
    engineId: string;
    entry: string;
    servingProfile: ServingProfile;
    durationMs: number;
    warnings?: string[];
    /** When supplied, strictly binds sealed artifact bytes to the digest computed by the engine builder. */
    expectedArtifactDigestHex?: string;
  }): Promise<BuiltArtifact> {
    const relFiles = await collectTrackedFilesStrict(params.rawOutDir, false);
    const files: ArtifactFileEntry[] = await runBoundedParallel(
      relFiles,
      IO_CONCURRENCY,
      async (rel) => {
        const { sha256Hex: digest, bytes } = await hashRegularFileStreamingNoFollow(path.join(params.rawOutDir, rel));
        return {
          path: rel,
          bytes,
          sha256Hex: digest,
          contentType: inferContentType(rel),
        };
      },
    );
    let totalBytes = 0;
    for (const file of files) {
      totalBytes += file.bytes;
    }

    const { canonicalManifest, canonicalBytes, artifactDigestHex, artifactDigestLabel } =
      normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: params.engineId,
        entry: params.entry,
        servingProfile: params.servingProfile,
        files,
        totalBytes,
      });

    if (
      params.expectedArtifactDigestHex !== undefined &&
      artifactDigestHex !== params.expectedArtifactDigestHex
    ) {
      throw new Error(
        `Built output modified before CAS sealing: computed digest ${artifactDigestHex} !== builder digest ${params.expectedArtifactDigestHex}`,
      );
    }

    const sealedDir = await this.checkStorePath(path.join(this.artifactsDir, artifactDigestHex), "directory", true);
    const artifactsDir = path.dirname(sealedDir);
    const filesSubDir = path.join(sealedDir, "files");

    let replacingCorruptArtifact = false;
    if (await this.exists(sealedDir)) {
      try {
        await this.verifySealedArtifact(artifactDigestHex);
        await syncDir(artifactsDir);
        return {
          manifest: canonicalManifest,
          artifactDigestHex,
          artifactDigestLabel,
          outDir: filesSubDir,
          durationMs: params.durationMs,
          warnings: params.warnings ?? [],
        };
      } catch {
        // Existing sealed artifact has a corrupted file or stale bad hardlink — atomically self-heal!
        replacingCorruptArtifact = true;
      }
    }

    await mkdir(artifactsDir, { recursive: true });
    const tmpDir = path.join(artifactsDir, `.tmp-art-${randomUUID()}`);
    const tmpFilesDir = path.join(tmpDir, "files");
    try {
      await mkdir(tmpFilesDir, { recursive: true });
      const artifactRelPaths = canonicalManifest.files.map((entry) => entry.path);
      assertNoCaseEquivalentPaths(artifactRelPaths);
      await ensureUniqueParentDirsNoSymlink(await verifyCanonicalWorkspaceRoot(tmpFilesDir), artifactRelPaths, undefined, false);
      // Store each unique artifact blob once in `blobs/` via bounded-parallel streaming copy and hardlink into `files/`!
      const uniqueArtifactBlobs: ArtifactFileEntry[] = [];
      const seenArtifactDigests = new Set<string>();
      for (const entry of canonicalManifest.files) {
        if (!seenArtifactDigests.has(entry.sha256Hex)) {
          seenArtifactDigests.add(entry.sha256Hex);
          uniqueArtifactBlobs.push(entry);
        }
      }
      const touchedShards = new Set<string>();
      const blobPathByDigest = new Map<string, string>();
      await runBoundedParallel(uniqueArtifactBlobs, IO_CONCURRENCY, async (entry) => {
        const blobPath = await this.ensureBlobFromFile(
          entry.sha256Hex,
          path.join(params.rawOutDir, entry.path),
          entry.bytes,
          touchedShards,
        );
        blobPathByDigest.set(entry.sha256Hex, blobPath);
      });
      await runBoundedParallel([...touchedShards], IO_CONCURRENCY, (dir) => syncDir(dir));
      await runBoundedParallel(canonicalManifest.files, IO_CONCURRENCY, async (entry) => {
        await this.linkBlobIntoArtifact(blobPathByDigest.get(entry.sha256Hex)!, path.join(tmpFilesDir, entry.path), true);
      });
      await writeFileDurable(path.join(tmpDir, "manifest.json"), canonicalBytes);
      await writeFileDurable(
        path.join(tmpDir, "sealed.json"),
        canonicalJson({ schemaVersion: 1, artifactDigestHex }),
      );
      await syncDirTree(tmpDir);

      if (replacingCorruptArtifact && (await this.exists(sealedDir))) {
        const corruptBackup = path.join(artifactsDir, `.tmp-corrupt-${randomUUID()}`);
        await renameWithWindowsBackoff(sealedDir, corruptBackup);
        try {
          await renameWithWindowsBackoff(tmpDir, sealedDir);
          await rm(corruptBackup, { recursive: true, force: true }).catch((cleanupErr: unknown) => {
            console.warn("[cas-store] failed to remove replaced corrupt artifact backup", {
              artifactDigestHex,
              corruptBackup,
              error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            });
          });
        } catch (swapErr) {
          await renameWithWindowsBackoff(corruptBackup, sealedDir).catch((rollbackErr: unknown) => {
            console.warn("[cas-store] failed to roll back corrupt artifact backup after seal swap failure", {
              artifactDigestHex,
              corruptBackup,
              sealedDir,
              swapError: swapErr instanceof Error ? swapErr.message : String(swapErr),
              rollbackError: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
            });
          });
          throw swapErr;
        }
      } else {
        const maxPublishAttempts = process.platform === "win32" ? 5 : 1;
        let publishDelayMs = 25;
        for (let attempt = 1; attempt <= maxPublishAttempts; attempt++) {
          try {
            await rename(tmpDir, sealedDir);
            break;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (
              (code === "EEXIST" ||
                code === "ENOTEMPTY" ||
                code === "EPERM" ||
                code === "EACCES" ||
                code === "EBUSY") &&
              (await this.exists(sealedDir))
            ) {
              await rm(tmpDir, { recursive: true, force: true });
              await this.verifySealedArtifact(artifactDigestHex);
              break;
            }
            const retryableWinLock =
              process.platform === "win32" &&
              (code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
              attempt < maxPublishAttempts;
            if (retryableWinLock) {
              await new Promise((r) => setTimeout(r, publishDelayMs));
              publishDelayMs *= 2;
              continue;
            }
            throw err;
          }
        }
      }
      await syncDir(artifactsDir);
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return {
      manifest: canonicalManifest,
      artifactDigestHex,
      artifactDigestLabel,
      outDir: filesSubDir,
      durationMs: params.durationMs,
      warnings: params.warnings ?? [],
    };
  }

  /** Authenticate only the sealed index. Callers must check each file they read against its entry. */
  async readSealedArtifactManifest(artifactDigestHex: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!isValidSha256Hex(artifactDigestHex)) throw new Error(`Invalid artifact digest: ${artifactDigestHex}`);
    const sealedDir = path.join(this.artifactsDir, artifactDigestHex);
    const sealedPath = await this.checkStorePath(path.join(sealedDir, "sealed.json"), "file");
    const sealedRaw = await readFile(sealedPath, "utf8");
    const sealed = JSON.parse(sealedRaw) as { schemaVersion?: number; artifactDigestHex?: string };
    if (sealed.schemaVersion !== 1 || sealed.artifactDigestHex !== artifactDigestHex) {
      throw new Error(`Corrupted sealed.json for artifact ${artifactDigestHex}`);
    }

    const manifestPath = await this.checkStorePath(path.join(sealedDir, "manifest.json"), "file");
    const rawManifest = await readFile(manifestPath, "utf8");
    const parsed = ArtifactManifestSchema.parse(JSON.parse(rawManifest));
    const rehashed = normalizeAndHashManifest(parsed);
    if (rehashed.artifactDigestHex !== artifactDigestHex) {
      throw new Error(
        `Artifact manifest digest mismatch: expected ${artifactDigestHex}, got ${rehashed.artifactDigestHex}`,
      );
    }

    const filesDir = await this.checkStorePath(path.join(sealedDir, "files"), "directory");
    return { manifest: rehashed.canonicalManifest, filesDir };
  }

  /**
   * Re-verifies manifest digest, Base32 label, exact file set, symlink absence, byte sizes,
   * and streaming SHA-256 hashes using bounded parallel I/O.
   */
  async verifySealedArtifact(
    artifactDigestHex: string,
    signal?: AbortSignal,
  ): Promise<{
    ok: true;
    manifest: ArtifactManifest;
    filesDir: string;
  }> {
    const { manifest, filesDir } = await this.readSealedArtifactManifest(artifactDigestHex, signal);
    const canonicalOutDir = await realpath(filesDir);
    const diskFiles = new Set<string>();
    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        signal?.throwIfAborted();
        const full = path.join(dir, entry.name);
        const st = await lstat(full);
        if (st.isSymbolicLink()) {
          throw new Error(`Symlink forbidden inside sealed artifact directory: ${full}`);
        }
        if (st.isDirectory()) {
          await walk(full);
        } else if (st.isFile()) {
          const rel = path.relative(canonicalOutDir, full).split(path.sep).join("/");
          assertSafeRelativePosixPath(rel);
          diskFiles.add(rel);
        } else {
          throw new Error(`Unsupported special file inside sealed artifact directory: ${full}`);
        }
      }
    };
    await walk(canonicalOutDir);

    if (diskFiles.size !== manifest.files.length) {
      throw new Error(
        `Sealed artifact file count mismatch on disk: found ${diskFiles.size}, manifest declares ${manifest.files.length}`,
      );
    }
    for (const entry of manifest.files) {
      if (!diskFiles.has(entry.path)) {
        throw new Error(`Manifest file missing on disk: ${entry.path}`);
      }
    }

    await runBoundedParallel(
      manifest.files,
      IO_CONCURRENCY,
      async (entry) => {
        signal?.throwIfAborted();
        const full = path.join(canonicalOutDir, entry.path);
        const st = await lstat(full);
        if (!st.isFile() || st.isSymbolicLink()) {
          throw new Error(`Manifest entry is not a regular file: ${entry.path}`);
        }
        if (st.size !== entry.bytes) {
          throw new Error(
            `Artifact file size mismatch for ${entry.path}: disk=${st.size}, manifest=${entry.bytes}`,
          );
        }
        const { sha256Hex: actualHex, bytes: streamedBytes } = await sha256FileStreaming(full, signal);
        if (streamedBytes !== entry.bytes) {
          throw new Error(
            `Artifact file size mismatch for ${entry.path}: disk=${streamedBytes}, manifest=${entry.bytes}`,
          );
        }
        if (actualHex !== entry.sha256Hex) {
          throw new Error(
            `Artifact file SHA-256 mismatch for ${entry.path}: disk=${actualHex}, manifest=${entry.sha256Hex}`,
          );
        }
      },
      signal,
    );

    signal?.throwIfAborted();
    return { ok: true, manifest, filesDir };
  }

  /**
   * Attempts atomic self-heal of a sealed artifact whose hardlinked files inside `artifacts/<digest>/files`
   * were corrupted on disk while `manifest.json` and the content-addressed `blobs/` remain valid and intact.
   * Returns verified `{ manifest, filesDir }` on success, or throws if manifest or any blob is corrupted/missing.
   */
  async repairSealedArtifactFromBlobs(
    artifactDigestHex: string,
  ): Promise<{ manifest: ArtifactManifest; filesDir: string }> {
    if (!isValidSha256Hex(artifactDigestHex)) {
      throw new Error(`Invalid artifact digest: ${artifactDigestHex}`);
    }
    const artDir = await this.checkStorePath(path.join(this.artifactsDir, artifactDigestHex), "directory");
    const manifestPath = await this.checkStorePath(path.join(artDir, "manifest.json"), "file");
    const manifestBytes = await readFile(manifestPath);
    const parsedManifest = ArtifactManifestSchema.parse(JSON.parse(manifestBytes.toString("utf8")));
    const { canonicalManifest, canonicalBytes, artifactDigestHex: recomputed } =
      normalizeAndHashManifest(parsedManifest);
    if (recomputed !== artifactDigestHex) {
      throw new Error(
        `Cannot self-heal artifact ${artifactDigestHex}: manifest digest mismatch (${recomputed})`,
      );
    }

    // Verify EVERY referenced blob hash & size via bounded-parallel streaming SHA-256 before mutating sealed dir!
    const safeBlobsDir = await this.checkStorePath(this.blobsDir, "directory");
    const verifiedShards = new Map<string, Promise<string>>();
    const relPaths = canonicalManifest.files.map((entry) => assertSafeRelativePosixPath(entry.path));
    assertNoCaseEquivalentPaths(relPaths);

    const verifiedEntries = await runBoundedParallel(
      canonicalManifest.files,
      IO_CONCURRENCY,
      async (entry) => {
        const blobPath = await this.verifyBlobUnderSafeBlobsDir(
          safeBlobsDir,
          verifiedShards,
          entry.sha256Hex,
          entry.bytes,
          `repair:${artifactDigestHex}:${entry.path}`,
        );
        return { entry, blobPath };
      },
    );

    const artifactsDir = path.dirname(artDir);
    const tmpDir = path.join(artifactsDir, `.tmp-heal-${randomUUID()}`);
    const tmpFilesDir = path.join(tmpDir, "files");
    try {
      await mkdir(tmpFilesDir, { recursive: true });
      await ensureUniqueParentDirsNoSymlink(await verifyCanonicalWorkspaceRoot(tmpFilesDir), relPaths, undefined, false);
      await runBoundedParallel(verifiedEntries, IO_CONCURRENCY, async ({ entry, blobPath }) => {
        await this.linkBlobIntoArtifact(blobPath, path.join(tmpFilesDir, entry.path), true);
      });
      await writeFileDurable(path.join(tmpDir, "manifest.json"), canonicalBytes);
      await writeFileDurable(
        path.join(tmpDir, "sealed.json"),
        canonicalJson({ schemaVersion: 1, artifactDigestHex }),
      );
      await syncDirTree(tmpDir);

      const corruptBackup = path.join(artifactsDir, `.tmp-corrupt-${randomUUID()}`);
      await renameWithWindowsBackoff(artDir, corruptBackup);
      try {
        await renameWithWindowsBackoff(tmpDir, artDir);
        await rm(corruptBackup, { recursive: true, force: true }).catch((cleanupErr: unknown) => {
          console.warn("[cas-store] failed to remove repaired corrupt artifact backup", {
            artifactDigestHex,
            corruptBackup,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        });
      } catch (swapErr) {
        await renameWithWindowsBackoff(corruptBackup, artDir).catch((rollbackErr: unknown) => {
          console.warn("[cas-store] failed to roll back corrupt artifact backup after repair swap failure", {
            artifactDigestHex,
            corruptBackup,
            artDir,
            swapError: swapErr instanceof Error ? swapErr.message : String(swapErr),
            rollbackError: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          });
        });
        throw swapErr;
      }
      await syncDir(artifactsDir);
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return this.verifySealedArtifact(artifactDigestHex);
  }

  /** Only the disposable copy belongs to preview eviction. Never pass a CAS directory to preview cleanup. */
  async copyCheckpointPreview(artifact: BuiltArtifact, signal?: AbortSignal) {
    const { filesDir, manifest } = await this.verifySealedArtifact(artifact.artifactDigestHex, signal);
    const tmpDir = await mkdtemp(path.join(this.stagingDir, "checkpoint-"));
    try {
      await runBoundedParallel(manifest.files, IO_CONCURRENCY, async entry => {
        signal?.throwIfAborted();
        const output = path.join(tmpDir, entry.path);
        await copyFileCowOrStream(path.join(filesDir, entry.path), output, entry.bytes);
        if ((await hashRegularFileStreamingNoFollow(output)).sha256Hex !== entry.sha256Hex) {
          throw new Error("Checkpoint preview digest mismatch");
        }
      });
      return { tmpDir, artifact: { ...artifact, manifest, outDir: tmpDir } };
    } catch (error) {
      await rm(tmpDir, { recursive: true, force: true });
      throw error;
    }
  }

  artifactFilesDir(artifactDigestHex: string): string {
    return path.join(this.artifactsDir, artifactDigestHex, "files");
  }

  async saveEvidenceBundle(evidence: PlaytestEvidence): Promise<string> {
    const dir = path.join(this.evidenceDir, evidence.evidenceId);
    const filePath = await this.checkStorePath(path.join(dir, "evidence.json"), "file", true);
    await writeFileAtomicDurable(filePath, JSON.stringify(evidence, null, 2));
    return filePath;
  }

  /**
   * Writes an immutable evidence bundle JSON file for a unique `evidenceId`, refusing to
   * overwrite an already-persisted evidence file with conflicting contents.
   */
  async saveEvidenceBundleImmutable(evidence: PlaytestEvidence): Promise<string> {
    const dir = path.join(this.evidenceDir, evidence.evidenceId);
    const filePath = await this.checkStorePath(path.join(dir, "evidence.json"), "file", true);
    const serialized = JSON.stringify(evidence, null, 2);
    if (await this.exists(filePath)) {
      const existing = await readFile(filePath, "utf8");
      if (existing === serialized) return filePath;
      throw new Error(`Immutable evidence bundle "${evidence.evidenceId}" already exists with conflicting payload`);
    }
    await writeFileAtomicDurable(filePath, serialized);
    return filePath;
  }

  async writeCandidateAsset(
    candidateId: string,
    extension: string,
    bytes: Uint8Array,
  ): Promise<{ contentHash: string; localPath: string }> {
    const contentHash = sha256Hex(bytes);
    const ext = extension.startsWith(".") ? extension : `.${extension}`;
    const localPath = await this.checkStorePath(
      path.join(this.candidatesDir, `${candidateId}-${contentHash.slice(0, 12)}${ext}`),
      "file",
      true,
    );
    await writeFileAtomicDurable(localPath, bytes);
    return { contentHash, localPath };
  }

  async hasSealedArtifact(artifactDigestHex: string): Promise<boolean> {
    if (!isValidSha256Hex(artifactDigestHex)) return false;
    return this.exists(path.join(this.artifactsDir, artifactDigestHex, "sealed.json"));
  }

  /** A damaged artifact directory may still be repaired from its manifest and blobs. */
  async hasCachedArtifact(artifactDigestHex: string): Promise<boolean> {
    if (!isValidSha256Hex(artifactDigestHex)) return false;
    const dir = await this.checkStorePath(path.join(this.artifactsDir, artifactDigestHex), "directory", true);
    return this.exists(dir);
  }

  /**
   * Computes physical disk usage across the CAS store (deduplicating same-inode hardlinks!)
   * and estimates bytes reclaimable under an optional retention policy.
   */
  async getStorageUsage(policy?: CasPrunePolicy): Promise<CasStorageUsage> {
    const seenInodes = new Set<string>();
    const measureTree = async (root: string, dedupGlobal = true): Promise<{ bytes: number; files: number }> => {
      let bytes = 0;
      let files = 0;
      const localSeen = new Set<string>();
      const walk = async (dir: string): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const ent of entries) {
          const full = path.join(dir, ent.name);
          const st = await lstat(full, { bigint: true }).catch(() => null);
          if (!st || st.isSymbolicLink()) continue;
          if (st.isDirectory()) {
            await walk(full);
          } else if (st.isFile()) {
            files++;
            const key = st.ino > 0n ? `${st.dev}:${st.ino}` : full;
            if (!localSeen.has(key)) {
              localSeen.add(key);
              bytes += Number(st.size);
            }
            if (dedupGlobal) seenInodes.add(key);
          }
        }
      };
      await walk(root);
      return { bytes, files };
    };

    const [blobs, sources, artifacts, evidence, candidates, staging] = await Promise.all([
      measureTree(this.blobsDir),
      measureTree(this.sourcesDir),
      measureTree(this.artifactsDir),
      measureTree(this.evidenceDir),
      measureTree(this.candidatesDir),
      measureTree(this.stagingDir),
    ]);

    // Compute exact global deduplicated bytes across all subtrees
    const globalSeen = new Set<string>();
    let totalBytes = 0;
    const walkTotal = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        const st = await lstat(full, { bigint: true }).catch(() => null);
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          await walkTotal(full);
        } else if (st.isFile()) {
          const key = st.ino > 0n ? `${st.dev}:${st.ino}` : full;
          if (!globalSeen.has(key)) {
            globalSeen.add(key);
            totalBytes += Number(st.size);
          }
        }
      }
    };
    await walkTotal(this.storeRoot);

    const sourceEntries = (await readdir(this.sourcesDir).catch(() => [])).filter((n) => isValidSha256Hex(n));
    const artifactEntries = (await readdir(this.artifactsDir).catch(() => [])).filter((n) => isValidSha256Hex(n));
    const evidenceEntries = (await readdir(this.evidenceDir).catch(() => [])).filter((n) => !n.startsWith("."));

    let reclaimableBytes = 0;
    const stagingDirs = await readdir(this.stagingDir).catch(() => []);
    for (const name of stagingDirs) {
      if (policy?.keepStagingBasenames?.has(name)) continue;
      reclaimableBytes += (await measureTree(path.join(this.stagingDir, name), false)).bytes;
    }
    if (policy) {
      const now = Date.now();
      const minAge = policy.minAgeMs ?? 0;
      const isOldEnough = async (p: string): Promise<boolean> => {
        if (minAge <= 0) return true;
        const st = await lstat(p).catch(() => null);
        return Boolean(st && now - st.mtimeMs >= minAge);
      };

      const keptBlobDigests = new Set<string>();
      for (const rev of sourceEntries) {
        const dir = path.join(this.sourcesDir, rev);
        if (policy.protectedSourceRevs.has(rev) || !(await isOldEnough(dir))) {
          const mf = await readFile(path.join(dir, "source-manifest.json"), "utf8").catch(() => null);
          if (mf) {
            try {
              const parsed = JSON.parse(mf) as SourceSnapshotManifest;
              for (const f of parsed.files ?? []) keptBlobDigests.add(f.sha256Hex);
            } catch {
              // ignore
            }
          }
        } else {
          reclaimableBytes += (await measureTree(dir, false)).bytes;
        }
      }

      for (const dig of artifactEntries) {
        const dir = path.join(this.artifactsDir, dig);
        if (policy.keepArtifactDigests.has(dig) || !(await isOldEnough(dir))) {
          const mf = await readFile(path.join(dir, "manifest.json"), "utf8").catch(() => null);
          if (mf) {
            try {
              const parsed = JSON.parse(mf) as ArtifactManifest;
              for (const f of parsed.files ?? []) keptBlobDigests.add(f.sha256Hex);
            } catch {
              // ignore
            }
          }
        } else {
          // Only count non-blob metadata bytes here; orphaned blobs are counted below
          const mfStat = await lstat(path.join(dir, "manifest.json")).catch(() => null);
          if (mfStat) reclaimableBytes += mfStat.size;
        }
      }

      for (const evId of evidenceEntries) {
        const dir = path.join(this.evidenceDir, evId);
        if (!policy.keepEvidenceIds.has(evId) && (await isOldEnough(dir))) {
          reclaimableBytes += (await measureTree(dir, false)).bytes;
        }
      }

      const candEntries = await readdir(this.candidatesDir).catch(() => []);
      for (const name of candEntries) {
        if (name.startsWith(".")) continue;
        const full = path.join(this.candidatesDir, name);
        if (!policy.keepCandidateBasenames?.has(name) && (await isOldEnough(full))) {
          const st = await lstat(full).catch(() => null);
          if (st?.isFile()) reclaimableBytes += st.size;
        }
      }

      const shards = await readdir(this.blobsDir).catch(() => []);
      for (const shard of shards) {
        if (shard.length !== 2) continue;
        const files = await readdir(path.join(this.blobsDir, shard)).catch(() => []);
        for (const dig of files) {
          if (!isValidSha256Hex(dig) || keptBlobDigests.has(dig)) continue;
          const full = path.join(this.blobsDir, shard, dig);
          if (await isOldEnough(full)) {
            const st = await lstat(full).catch(() => null);
            if (st?.isFile()) reclaimableBytes += st.size;
          }
        }
      }
    }

    return {
      totalBytes,
      blobsBytes: blobs.bytes,
      sourcesBytes: sources.bytes,
      artifactsBytes: artifacts.bytes,
      evidenceBytes: evidence.bytes,
      candidatesBytes: candidates.bytes,
      stagingBytes: staging.bytes,
      blobCount: blobs.files,
      sourceSnapshotCount: sourceEntries.length,
      artifactCount: artifactEntries.length,
      evidenceCount: evidenceEntries.length,
      reclaimableBytes: Math.min(totalBytes, reclaimableBytes),
    };
  }

  /**
   * Verifies every component from `canonicalStoreRoot` down to `targetPath` has ZERO symlinks/junctions
   * and resolves strictly inside `canonicalStoreRoot`. Throws `SandboxViolationError` on any violation!
   */
  private async assertSafeCasDescendant(
    targetPath: string,
    expectedKind?: "file" | "directory",
  ): Promise<string> {
    if (!this.canonicalStoreRoot) {
      await this.init();
    }
    const root = this.canonicalStoreRoot!;
    const absTarget = path.resolve(targetPath);
    const rel = path.relative(root, absTarget);
    const rawRel = path.relative(this.storeRoot, absTarget);
    const effectiveRel =
      rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
        ? rel
        : rawRel;
    if (
      !effectiveRel ||
      effectiveRel === ".." ||
      effectiveRel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(effectiveRel)
    ) {
      throw new SandboxViolationError(`Path escapes CAS store root: ${targetPath}`);
    }
    const segments = effectiveRel.split(path.sep).filter(Boolean);
    let cur = root;
    for (let i = 0; i < segments.length; i++) {
      cur = path.join(cur, segments[i]!);
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new SandboxViolationError(`Symlink or junction forbidden inside CAS store: ${cur}`);
      }
      const isLast = i === segments.length - 1;
      if (!isLast && !st.isDirectory()) {
        throw new SandboxViolationError(`Expected directory segment inside CAS store: ${cur}`);
      }
      if (isLast && expectedKind === "directory" && !st.isDirectory()) {
        throw new SandboxViolationError(`Expected directory inside CAS store: ${cur}`);
      }
      if (isLast && expectedKind === "file" && !st.isFile()) {
        throw new SandboxViolationError(`Expected regular file inside CAS store: ${cur}`);
      }
    }
    const real = await realpath(cur);
    const realRel = path.relative(root, real);
    if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      throw new SandboxViolationError(`Real path escapes CAS store root: ${cur} -> ${real}`);
    }
    return real;
  }

  /**
   * Safe reachability-based CAS garbage collector:
   * 1) NEVER removes any sourceRev in `protectedSourceRevs` (committed history stays 100% restorable)
   * 2) Rejects ANY symlink/junction anywhere inside CAS before deleting a single file
   * 3) Prunes cold artifacts & evidence outside `keepArtifactDigests` / `keepEvidenceIds` and orphan staging/candidates
   * 4) Sweeps unreferenced `blobs/` ONLY when 100% of surviving manifests & protectedSourceRevs verify cleanly (fail-closed!)
   */
  async pruneCache(policy: CasPrunePolicy): Promise<CasPruneResult> {
    if (!this.canonicalStoreRoot) {
      await this.init();
    }
    // Upfront recursive structural symlink/junction scan of the ENTIRE CAS tree BEFORE deleting a single file!
    const assertTreeNoSymlinks = async (dirPath: string): Promise<void> => {
      const safeDir = await this.assertSafeCasDescendant(dirPath, "directory");
      const entries = await readdir(safeDir, { withFileTypes: true });
      for (const ent of entries) {
        const full = path.join(safeDir, ent.name);
        const st = await lstat(full);
        if (st.isSymbolicLink()) {
          throw new SandboxViolationError(`Symlink or junction forbidden inside CAS store: ${full}`);
        }
        if (st.isDirectory()) {
          await assertTreeNoSymlinks(full);
        } else if (st.isFile()) {
          await this.assertSafeCasDescendant(full, "file");
        }
      }
    };
    for (const sub of [
      this.stagingDir,
      this.sourcesDir,
      this.artifactsDir,
      this.evidenceDir,
      this.candidatesDir,
      this.blobsDir,
    ]) {
      if (await this.exists(sub)) {
        await assertTreeNoSymlinks(sub);
      }
    }

    const before = await this.getStorageUsage();
    const now = Date.now();
    const minAge = policy.minAgeMs ?? 0;
    const isOldEnough = async (p: string): Promise<boolean> => {
      if (minAge <= 0) return true;
      const st = await lstat(p).catch(() => null);
      return Boolean(st && now - st.mtimeMs >= minAge);
    };

    const safeRmInsideCas = async (targetPath: string, recursive: boolean): Promise<void> => {
      const safe = await this.assertSafeCasDescendant(targetPath);
      await rm(safe, { recursive, force: true });
    };

    let removedSources = 0;
    let removedArtifacts = 0;
    let removedEvidence = 0;
    let removedCandidates = 0;
    let removedBlobs = 0;

    // 1. Clean abandoned staging dirs (preserving any active staging entries such as live draft preview)
    const stagingEntries = await readdir(this.stagingDir).catch(() => []);
    for (const name of stagingEntries) {
      if (policy.keepStagingBasenames?.has(name)) continue;
      const full = path.join(this.stagingDir, name);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, true);
      }
    }

    // 2. Remove unreferenced source snapshots (failed/cancelled attempts)
    const sourceEntries = await readdir(this.sourcesDir).catch(() => []);
    for (const rev of sourceEntries) {
      if (rev.startsWith(".tmp-")) {
        const full = path.join(this.sourcesDir, rev);
        if (await isOldEnough(full)) await safeRmInsideCas(full, true);
        continue;
      }
      if (!isValidSha256Hex(rev) || policy.protectedSourceRevs.has(rev)) continue;
      const full = path.join(this.sourcesDir, rev);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, true);
        removedSources++;
      }
    }

    // 3. Prune cold / unreferenced built artifacts
    const artifactEntries = await readdir(this.artifactsDir).catch(() => []);
    for (const dig of artifactEntries) {
      if (dig.startsWith(".tmp-")) {
        const full = path.join(this.artifactsDir, dig);
        if (await isOldEnough(full)) await safeRmInsideCas(full, true);
        continue;
      }
      if (!isValidSha256Hex(dig) || policy.keepArtifactDigests.has(dig)) continue;
      const full = path.join(this.artifactsDir, dig);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, true);
        removedArtifacts++;
      }
    }

    // 4. Prune cold / unreferenced evidence bundles
    const evidenceEntries = await readdir(this.evidenceDir).catch(() => []);
    for (const evId of evidenceEntries) {
      if (evId.startsWith(".") || policy.keepEvidenceIds.has(evId)) continue;
      const full = path.join(this.evidenceDir, evId);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, true);
        removedEvidence++;
      }
    }

    // 5. Prune orphan unadopted asset candidates
    const candEntries = await readdir(this.candidatesDir).catch(() => []);
    for (const name of candEntries) {
      if (name.startsWith(".") || policy.keepCandidateBasenames?.has(name)) continue;
      const full = path.join(this.candidatesDir, name);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, false);
        removedCandidates++;
      }
    }

    // 6. Fail-closed authoritative blob reachability sweep:
    //    NEVER delete a single blob if ANY surviving source/artifact manifest or protectedSourceRev
    //    is missing, unreadable, malformed, or digest-mismatched!
    const abortBlobSweep = async (): Promise<CasPruneResult> => {
      const usageAfter = await this.getStorageUsage(policy);
      return {
        freedBytes: Math.max(0, before.totalBytes - usageAfter.totalBytes),
        removedSources,
        removedArtifacts,
        removedEvidence,
        removedCandidates,
        removedBlobs: 0,
        usageAfter,
      };
    };

    const readDirOrFailClosed = async (dir: string): Promise<string[] | null> => {
      try {
        return await readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        return null;
      }
    };

    const liveBlobs = new Set<string>();
    const verifiedSurvivingSources = new Set<string>();
    const survivingSources = await readDirOrFailClosed(this.sourcesDir);
    if (!survivingSources) return abortBlobSweep();
    for (const rev of survivingSources) {
      if (rev.startsWith(".tmp-")) return abortBlobSweep();
      if (!isValidSha256Hex(rev)) continue;
      const manifestPath = path.join(this.sourcesDir, rev, "source-manifest.json");
      let raw: string;
      try {
        const safeManifest = await this.assertSafeCasDescendant(manifestPath, "file");
        raw = await readFile(safeManifest, "utf8");
      } catch {
        return abortBlobSweep();
      }
      try {
        const parsed = JSON.parse(raw) as SourceSnapshotManifest;
        if (
          !parsed ||
          parsed.schemaVersion !== 1 ||
          !Array.isArray(parsed.files) ||
          sha256Hex(canonicalJson(parsed)) !== rev
        ) {
          return abortBlobSweep();
        }
        for (const f of parsed.files) {
          if (!f || !isValidSha256Hex(f.sha256Hex)) return abortBlobSweep();
          liveBlobs.add(f.sha256Hex);
        }
        verifiedSurvivingSources.add(rev);
      } catch {
        return abortBlobSweep();
      }
    }
    for (const protectedRev of policy.protectedSourceRevs) {
      if (!verifiedSurvivingSources.has(protectedRev)) {
        return abortBlobSweep();
      }
    }

    const survivingArtifacts = await readDirOrFailClosed(this.artifactsDir);
    if (!survivingArtifacts) return abortBlobSweep();
    for (const dig of survivingArtifacts) {
      if (dig.startsWith(".tmp-")) return abortBlobSweep();
      if (!isValidSha256Hex(dig)) continue;
      const manifestPath = path.join(this.artifactsDir, dig, "manifest.json");
      let raw: string;
      try {
        const safeManifest = await this.assertSafeCasDescendant(manifestPath, "file");
        raw = await readFile(safeManifest, "utf8");
      } catch {
        return abortBlobSweep();
      }
      try {
        const parsed = JSON.parse(raw) as ArtifactManifest;
        if (!parsed || !Array.isArray(parsed.files)) {
          return abortBlobSweep();
        }
        const hashed = normalizeAndHashManifest(parsed);
        if (hashed.artifactDigestHex !== dig) {
          return abortBlobSweep();
        }
        for (const f of hashed.canonicalManifest.files) {
          if (!isValidSha256Hex(f.sha256Hex)) return abortBlobSweep();
          liveBlobs.add(f.sha256Hex);
        }
      } catch {
        return abortBlobSweep();
      }
    }

    const shards = await readdir(this.blobsDir).catch(() => []);
    for (const shard of shards) {
      if (shard.length !== 2) continue;
      const shardDir = await this.assertSafeCasDescendant(path.join(this.blobsDir, shard), "directory");
      const files = await readdir(shardDir).catch(() => []);
      for (const dig of files) {
        if (dig.startsWith(".tmp-")) {
          const full = path.join(shardDir, dig);
          if (await isOldEnough(full)) await safeRmInsideCas(full, false);
          continue;
        }
        if (!isValidSha256Hex(dig) || liveBlobs.has(dig)) continue;
        const full = path.join(shardDir, dig);
        if (await isOldEnough(full)) {
          const safeFile = await this.assertSafeCasDescendant(full, "file");
          await rm(safeFile, { force: true });
          removedBlobs++;
        }
      }
    }

    const usageAfter = await this.getStorageUsage(policy);
    return {
      freedBytes: Math.max(0, before.totalBytes - usageAfter.totalBytes),
      removedSources,
      removedArtifacts,
      removedEvidence,
      removedCandidates,
      removedBlobs,
      usageAfter,
    };
  }

  private async exists(targetPath: string): Promise<boolean> {
    try {
      await lstat(targetPath);
      return true;
    } catch {
      return false;
    }
  }
}
