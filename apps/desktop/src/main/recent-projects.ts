import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  assertNoSymlinkPath,
  decodeImageRgba,
  decodePngRgba,
  encodePngRgba,
  encodeCoverWebp,
  extractEvidenceRetentionTopDir,
  isOutsideRoot,
  LocalCasStore,
  MAX_IMAGE_BYTES,
  probeImageBytes,
  readRegularFileBounded,
  resizeRgba,
  SandboxViolationError,
  type DecodedRgbaImage,
  type ProbedImageInfo,
} from "@pressmake/core";
import { CLOUD_LIMITS } from "@pressmake/cloud-contract";
import { PlaytestEvidenceSchema, type PlaytestEvidence } from "@pressmake/protocol";
import {
  CANONICAL_COVER_PATHS,
  CANONICAL_COVER_RASTER_EXTENSIONS,
  MAX_ASSETS_MANIFEST_BYTES,
  MAX_COVER_HTML_BYTES,
  classifyCloudCoverMetadata,
  extractDeclaredPosterPaths,
  extractMetaImageCandidates,
  isCanonicalTitleBackdropPath,
  normalizeSafePosterCandidate,
  parseCloudCoverMetadata,
  type CloudCoverFreshness,
  type CloudCoverMetadata,
} from "@pressmake/studio-host/main";
import type { ManagedProjectSummary } from "../shared/ipc-contract.js";
import { PROJECT_COVER_EXTENSIONS, writeProjectCoverFile } from "./project-cover-files.js";
import {
  computeCoverCacheKey,
  COVER_THUMBNAIL_CACHE_DIRNAME,
  ledgerSignature,
  listRegularFilesInVerifiedDir,
  resolveExistingFilename,
  sharedRecentProjectsCache,
  type CachedCoverEntry,
  type CoverFileStat,
  type DirectoryRegularFiles,
  type LedgerQuickStats,
  type RecentProjectsCache,
} from "./recent-projects-cache.js";

export const KNOWN_TEMPLATE_COVER_FILES: Readonly<Record<string, string>> = {
  "harbor-post-pilot": "tpl-harbor-post-pilot.webp",
  "pixel-dash": "tpl-pixel-dash.webp",
  "gate-rush": "tpl-gate-rush.webp",
  "reedlight-post": "tpl-reedlight-post.webp",
  "alpine-drift": "tpl-alpine-drift.webp",
  "toy-warehouse-night-race": "tpl-toy-warehouse-night-race.webp",
  "unbound-nightline": "tpl-unbound-nightline.webp",
  "runespire-vale": "tpl-runespire-vale.webp",
  "brasswind-skyport": "tpl-brasswind-skyport.webp",
  "atelier-chronometer": "tpl-atelier-chronometer.webp",
  "breakwater-ops": "tpl-breakwater-ops.webp",
  "lantern-hopper": "tpl-lantern-hopper.webp",
  "puzzle-room-3d": "tpl-puzzle-room-3d.webp",
  "forward-plus-3d": "tpl-forward-plus-3d.webp",
};

const MAX_INLINE_COVER_BYTES = 192 * 1024;
const MAX_PERSISTED_PNG_BYTES = 190 * 1024;
const MAX_EVIDENCE_COVER_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_EVIDENCE_COVER_JSON_BYTES = 2 * 1024 * 1024;
const MAX_RECENT_PROJECTS = 64;
const MIN_CUSTOM_BACKDROP_WIDTH = 240;
const MAX_CLOUD_COVER_META_BYTES = 4096;
const STALE_COVER_MIRROR_WINDOW_MS = 10_000;
const COVER_PROBE_OPTIONS = { maxDimension: 4096, maxPixels: 16 * 1024 * 1024, stillOnly: true };
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const LEGACY_DESKTOP_ASSET_STEMS = ["backdrop", "thumbnail", "key-art"] as const;
const CLOUD_COVER_FILENAMES = ["cloud-cover.webp", "cloud-cover.png", "cloud-cover.jpg"] as const;
const PROJECT_COVER_FILENAMES = PROJECT_COVER_EXTENSIONS.map((extension) => `cover${extension}`);

interface CoverCandidate {
  extension: ProbedImageInfo["extension"];
  buffer?: Buffer;
  dataUrl: string;
  width: number;
}

interface ReadSafeImageOptions {
  bundledInAsar?: boolean;
  cache?: RecentProjectsCache;
  coverCacheUserDataDir?: string;
  minSourceWidth?: number;
  needBuffer?: boolean;
  expectedSha256Hex?: string;
}

function decodeDataUrlBuffer(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(",");
  return Buffer.from(comma >= 0 ? dataUrl.slice(comma + 1) : "", "base64");
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );
  return results;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

type AsarPathApi = Pick<typeof path, "resolve" | "parse" | "join" | "sep">;

export function findAsarArchiveRoot(targetPath: string, pathApi: AsarPathApi = path): string | null {
  const resolved = pathApi.resolve(targetPath);
  const { root } = pathApi.parse(resolved);
  const tail = resolved.slice(root.length);
  const segments = tail.split(pathApi.sep).filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    if (/\.asar$/i.test(segments[i]!)) {
      return pathApi.join(root, ...segments.slice(0, i + 1));
    }
  }
  return null;
}

export function isPathInsideAsarArchive(targetPath: string, pathApi: AsarPathApi = path): boolean {
  const resolved = pathApi.resolve(targetPath);
  const archiveRoot = findAsarArchiveRoot(resolved, pathApi);
  return archiveRoot !== null && resolved !== archiveRoot;
}

export function resolveDefaultTemplateMediaDirs(opts?: {
  moduleDir?: string;
  resourcesPath?: string;
  pathApi?: AsarPathApi;
}): string[] {
  const pathApi = opts?.pathApi ?? path;
  const moduleDir = pathApi.resolve(opts?.moduleDir ?? THIS_DIR);
  const resourcesPath =
    opts?.resourcesPath !== undefined
      ? opts.resourcesPath
      : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | null | undefined) => {
    if (!candidate) return;
    const resolved = pathApi.resolve(candidate);
    const key = pathApi.sep === "\\" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(resolved);
  };

  const asarRoot = findAsarArchiveRoot(moduleDir, pathApi);
  if (asarRoot) {
    add(pathApi.join(asarRoot, "renderer", "media"));
  }
  if (typeof resourcesPath === "string" && resourcesPath.trim().length > 0) {
    add(pathApi.join(resourcesPath, "renderer", "media"));
    add(pathApi.join(resourcesPath, "app.asar", "renderer", "media"));
  }
  add(pathApi.resolve(moduleDir, "../renderer/media"));
  add(pathApi.resolve(moduleDir, "../../renderer/media"));
  add(pathApi.resolve(moduleDir, "../../../workbench/dist/media"));
  add(pathApi.resolve(moduleDir, "../../../workbench/src/media"));
  add(pathApi.resolve(moduleDir, "../../../workbench/src/rail-templates-craft/covers"));
  return dirs;
}

function getDefaultTemplateMediaDirs(): string[] {
  return resolveDefaultTemplateMediaDirs();
}

function encodeCoverThumbnail(decoded: DecodedRgbaImage): Buffer | null {
  const longestSide = Math.max(decoded.width, decoded.height);
  let previousRatio = 0;
  for (const side of [480, 384, 320, 240, 192]) {
    const ratio = Math.min(1, side / longestSide);
    if (ratio === previousRatio) continue;
    previousRatio = ratio;
    const width = Math.max(1, Math.round(decoded.width * ratio));
    const height = Math.max(1, Math.round(decoded.height * ratio));
    const png = encodePngRgba(ratio === 1 ? decoded : resizeRgba(decoded, width, height, "bilinear"));
    if (png.byteLength <= MAX_PERSISTED_PNG_BYTES) return png;
  }
  return null;
}

export interface RecentProjectRecord {
  workspaceDir: string;
  projectId: string;
  name: string;
  engineId: string;
  skeletonId: string;
  updatedAt: string;
}

interface RecentProjectsFile {
  schemaVersion: 1;
  entries: RecentProjectRecord[];
}

function normKey(p: string): string {
  const abs = path.resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function isInsideDir(parent: string, child: string): boolean {
  const rel = path.relative(normKey(parent), normKey(child));
  return rel !== "" && !isOutsideRoot(rel);
}

function projectContainsCoverCache(projectDir: string, userDataDir: string): boolean {
  const cacheDir = path.join(userDataDir, COVER_THUMBNAIL_CACHE_DIRNAME);
  return normKey(projectDir) === normKey(cacheDir) || isInsideDir(projectDir, cacheDir);
}

// A newly activated window can bind its own store while the old window is still recording.
const recentWrites = new Map<string, Promise<void>>();
// Only active verified reads need to observe a replacement. Paths do not accumulate here.
const recentReaders = new Map<string, Set<{ replaced: boolean }>>();

async function readRecentFile(file: string, forUpdate: boolean): Promise<Buffer> {
  const key = normKey(file);
  const readers = recentReaders.get(key) ?? new Set<{ replaced: boolean }>();
  const reader = { replaced: false };
  readers.add(reader);
  recentReaders.set(key, readers);
  let retriedExternalRename = false;
  try {
    for (;;) {
      reader.replaced = false;
      try {
        const data = await readRegularFileBounded(file, 1024 * 1024);
        // A local rename may also complete after handle verification, while
        // reading or closing. Reopen and verify the replacement from scratch.
        if (!reader.replaced) return data;
      } catch (error) {
        if (!(error instanceof SandboxViolationError) || error.message !== `File changed while opening: ${file}`) throw error;
        // The reader may observe the rename before the writer's completion callback.
        if (!forUpdate) await recentWrites.get(key)?.catch(() => {});
        if (!reader.replaced) {
          if (retriedExternalRename) throw error;
          retriedExternalRename = true;
        }
      }
    }
  } finally {
    readers.delete(reader);
    if (!readers.size) recentReaders.delete(key);
  }
}

export class RecentProjectsStore {

  constructor(private readonly filePath: string) {}

  private serializeWrite(fn: () => Promise<void>): Promise<void> {
    const key = normKey(this.filePath);
    const previous = recentWrites.get(key) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    recentWrites.set(key, next);
    return next.finally(() => {
      if (recentWrites.get(key) === next) recentWrites.delete(key);
    });
  }

  async readEntries(forUpdate = false): Promise<RecentProjectRecord[]> {
    try {
      const raw = await readRecentFile(this.filePath, forUpdate);
      const parsed = JSON.parse(raw.toString("utf8")) as Partial<RecentProjectsFile>;
      if (!Array.isArray(parsed.entries)) throw new Error("Invalid recent projects file");
      return parsed.entries.filter(
        (e): e is RecentProjectRecord =>
          Boolean(e && typeof e.workspaceDir === "string" && typeof e.projectId === "string" && typeof e.name === "string"),
      ).slice(0, MAX_RECENT_PROJECTS);
    } catch (error) {
      if (forUpdate && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }

  private async writeEntries(entries: RecentProjectRecord[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const payload: RecentProjectsFile = { schemaVersion: 1, entries: entries.slice(0, MAX_RECENT_PROJECTS) };
    const tmp = `${this.filePath}.tmp-${randomUUID()}`;
    try {
      await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await rename(tmp, this.filePath);
      recentReaders.get(normKey(this.filePath))?.forEach(reader => { reader.replaced = true; });
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  record(entry: RecentProjectRecord): Promise<void> {
    return this.serializeWrite(async () => {
      const existing = await this.readEntries(true);
      const key = normKey(entry.workspaceDir);
      const filtered = existing.filter((e) => normKey(e.workspaceDir) !== key);
      filtered.unshift(entry);
      await this.writeEntries(filtered);
    });
  }

  remove(workspaceDir: string): Promise<void> {
    return this.serializeWrite(async () => {
      const existing = await this.readEntries(true);
      const key = normKey(workspaceDir);
      const next = existing.filter((e) => normKey(e.workspaceDir) !== key);
      if (next.length !== existing.length) {
        await this.writeEntries(next);
      }
    });
  }
}

function readLedgerQuickStats(
  ledgerPath: string,
  projectId: string,
): LedgerQuickStats {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true });
    db.exec("PRAGMA trusted_schema = OFF");
    const proj = db.prepare(`
      SELECT name, preview_rev, updated_at,
        (SELECT COUNT(*) FROM revisions WHERE project_id = projects.project_id) AS revision_count
      FROM projects WHERE project_id = ?
    `).get(projectId) as { name?: string; preview_rev: number | null; updated_at?: string; revision_count: number } | undefined;
    const previewRev = proj?.preview_rev ?? null;
    let previewArtifactDigestHex: string | undefined;
    let previewSourceRev: string | undefined;
    if (typeof previewRev === "number" && Number.isSafeInteger(previewRev) && previewRev >= 1) {
      try {
        const revRow = db.prepare(`
          SELECT artifact_digest_hex, source_rev
          FROM revisions
          WHERE project_id = ? AND revision = ?
          LIMIT 1
        `).get(projectId, previewRev) as { artifact_digest_hex?: string; source_rev?: string } | undefined;
        if (typeof revRow?.artifact_digest_hex === "string" && revRow.artifact_digest_hex.trim()) {
          previewArtifactDigestHex = revRow.artifact_digest_hex.trim().toLowerCase();
        }
        if (typeof revRow?.source_rev === "string" && revRow.source_rev.trim()) {
          previewSourceRev = revRow.source_rev.trim();
        }
      } catch {
        // Minimal test fixtures may omit source_rev or artifact_digest_hex columns.
        try {
          const revRow = db.prepare(`
            SELECT artifact_digest_hex
            FROM revisions
            WHERE project_id = ? AND revision = ?
            LIMIT 1
          `).get(projectId, previewRev) as { artifact_digest_hex?: string } | undefined;
          if (typeof revRow?.artifact_digest_hex === "string" && revRow.artifact_digest_hex.trim()) {
            previewArtifactDigestHex = revRow.artifact_digest_hex.trim().toLowerCase();
          }
        } catch {
          // ignore minimal schema
        }
      }
    }
    return {
      ...(typeof proj?.name === "string" && proj.name.trim().length > 0 ? { name: proj.name } : {}),
      previewRev,
      revisionCount: Number(proj?.revision_count ?? 0),
      ...(typeof proj?.updated_at === "string" ? { updatedAt: proj.updated_at } : {}),
      ...(previewArtifactDigestHex ? { previewArtifactDigestHex } : {}),
      ...(previewSourceRev ? { previewSourceRev } : {}),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

async function tryResizeCoverWithElectron(buf: Buffer): Promise<Buffer | null> {
  if (!process.versions.electron) return null;
  try {
    const { nativeImage } = await import("electron");
    const image = nativeImage.createFromBuffer(buf);
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    for (const side of [360, 240, 192]) {
      const ratio = Math.min(1, side / Math.max(width, height));
      const resized = ratio === 1 ? image : image.resize({
        width: Math.max(1, Math.round(width * ratio)),
        height: Math.max(1, Math.round(height * ratio)),
        quality: "better",
      });
      const png = resized.toPNG();
      if (png.length > 0 && png.length <= MAX_PERSISTED_PNG_BYTES) return png;
    }
    return null;
  } catch {
    return null;
  }
}

async function tryEncodeCoverThumbnail(buf: Buffer, meta: ProbedImageInfo): Promise<Buffer | null> {
  try {
    const image = meta.extension === ".png" ? decodePngRgba(buf) : decodeImageRgba(buf);
    const thumbnail = encodeCoverThumbnail(image);
    if (thumbnail) return thumbnail;
  } catch {
    // Interlaced/16-bit PNGs or non-baseline rasters may require Electron's raster decoder.
  }
  return tryResizeCoverWithElectron(buf);
}

async function statSafeCoverFile(
  file: string,
  maxBytes: number,
  bundledInAsar = false,
): Promise<CoverFileStat | null> {
  try {
    if (bundledInAsar) {
      // Electron's virtual ASAR entries do not have native BigInt file metadata or stable synthetic inodes.
      // Validate the outer archive path has no symlinks without assuming the archive node itself is a directory
      // or file across Electron versions, then stat the virtual entry inside the archive.
      const archiveRoot = findAsarArchiveRoot(file);
      if (!archiveRoot) return null;
      await assertNoSymlinkPath(archiveRoot);
      const st = await lstat(file);
      return !st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= maxBytes
        ? { canonicalPath: path.resolve(file), mtimeKey: String(st.mtimeMs), size: st.size }
        : null;
    }
    await assertNoSymlinkPath(file, { leaf: "file" });
    const st = await lstat(file, { bigint: true });
    if (!st.isFile() || st.size <= 0n || st.size > BigInt(maxBytes)) return null;
    const canonicalPath = await realpath(file);
    if (canonicalPath !== path.resolve(file)) {
      await assertNoSymlinkPath(file, { leaf: "file" });
    }
    return {
      canonicalPath,
      mtimeKey: st.mtimeNs.toString(),
      size: Number(st.size),
      fileIdentity: `${st.dev}:${st.ino}:${st.ctimeNs}`,
    };
  } catch {
    return null;
  }
}

async function readSafeImageCandidate(
  file: string,
  options: ReadSafeImageOptions = {},
): Promise<CoverCandidate | null> {
  const bundledInAsar = options.bundledInAsar === true;
  const cache = options.cache ?? sharedRecentProjectsCache;
  const minWidth = options.minSourceWidth ?? 0;
  const expectedSha = options.expectedSha256Hex?.trim().toLowerCase();
  try {
    const baseStat = await statSafeCoverFile(file, MAX_IMAGE_BYTES, bundledInAsar);
    if (!baseStat) return null;
    const fileStat: CoverFileStat = expectedSha
      ? { ...baseStat, verifiedSourceSha256Hex: expectedSha }
      : baseStat;

    const memHit = cache.getMemoryCover(fileStat, bundledInAsar);
    if (memHit && memHit.width >= minWidth) {
      return {
        ...memHit,
        ...(options.needBuffer ? { buffer: decodeDataUrlBuffer(memHit.dataUrl) } : {}),
      };
    }

    if (!bundledInAsar && options.coverCacheUserDataDir && fileStat.size > MAX_PERSISTED_PNG_BYTES) {
      const diskHit = await cache.readDiskThumbnail(
        options.coverCacheUserDataDir,
        fileStat,
        MAX_PERSISTED_PNG_BYTES,
        COVER_PROBE_OPTIONS,
      );
      // Downscaling can take a valid full-size backdrop below the source-width threshold.
      if (diskHit && diskHit.width >= minWidth) {
        cache.setMemoryCover(fileStat, diskHit, false);
        return {
          ...diskHit,
          ...(options.needBuffer ? { buffer: decodeDataUrlBuffer(diskHit.dataUrl) } : {}),
        };
      }
    }

    let buf: Buffer;
    if (bundledInAsar) {
      // Electron's virtual ASAR entries have no matching real file-handle identity.
      buf = await readFile(file);
      if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) return null;
    } else {
      buf = await readRegularFileBounded(file, MAX_IMAGE_BYTES);
      const current = await statSafeCoverFile(file, MAX_IMAGE_BYTES);
      const currentStat = current && expectedSha ? { ...current, verifiedSourceSha256Hex: expectedSha } : current;
      if (!currentStat || computeCoverCacheKey(currentStat) !== computeCoverCacheKey(fileStat) || buf.length !== fileStat.size) {
        return null;
      }
    }
    if (expectedSha && createHash("sha256").update(buf).digest("hex") !== expectedSha) {
      return null;
    }
    const meta = probeImageBytes(buf, COVER_PROBE_OPTIONS);
    if (meta.width < minWidth) return null;
    let { extension, mediaType } = meta;
    let wasResized = false;
    if (buf.byteLength > (extension === ".png" ? MAX_PERSISTED_PNG_BYTES : MAX_INLINE_COVER_BYTES)) {
      if (extension === ".webp" || extension === ".jpg") {
        try {
          buf = await encodeCoverWebp(buf, 480, 270, MAX_INLINE_COVER_BYTES);
          extension = ".webp";
          mediaType = "image/webp";
          wasResized = true;
        } catch {
          const thumbnail = await tryEncodeCoverThumbnail(buf, meta);
          if (!thumbnail) return null;
          buf = thumbnail;
          extension = ".png";
          mediaType = "image/png";
          wasResized = true;
        }
      } else {
        const thumbnail = await tryEncodeCoverThumbnail(buf, meta);
        if (!thumbnail) return null;
        buf = thumbnail;
        extension = ".png";
        mediaType = "image/png";
        wasResized = true;
      }
    } else if (extension === ".jpg") {
      // The JPEG probe checks the container. Validate scan data via decoder, falling back to sharp for valid non-baseline JPEGs.
      try {
        decodeImageRgba(buf);
      } catch {
        buf = await encodeCoverWebp(
          buf,
          Math.min(meta.width, 480),
          Math.min(meta.height, 270),
          MAX_INLINE_COVER_BYTES,
        );
        extension = ".webp";
        mediaType = "image/webp";
        wasResized = true;
      }
    }
    const entry: CachedCoverEntry = {
      extension,
      dataUrl: `data:${mediaType};base64,${buf.toString("base64")}`,
      width: meta.width,
    };
    cache.setMemoryCover(fileStat, entry, bundledInAsar);
    if (wasResized && extension === ".png" && !bundledInAsar && options.coverCacheUserDataDir) {
      await cache.writeDiskThumbnail(options.coverCacheUserDataDir, fileStat, buf);
    }
    return { ...entry, ...(options.needBuffer ? { buffer: buf } : {}) };
  } catch {
    return null;
  }
}

async function readInlineCloudWebp(
  filePath: string,
  maxBytes: number,
  cache: RecentProjectsCache = sharedRecentProjectsCache,
  expectedSha256Hex?: string,
): Promise<string | null> {
  try {
    const expectedSha = expectedSha256Hex?.trim().toLowerCase();
    const baseStat = await statSafeCoverFile(filePath, maxBytes, false);
    if (!baseStat) return null;
    const fileStat: CoverFileStat = expectedSha
      ? { ...baseStat, verifiedSourceSha256Hex: expectedSha }
      : baseStat;
    const memHit = cache.getMemoryCover(fileStat, false);
    if (memHit && memHit.extension === ".webp") return memHit.dataUrl;
    const buffer = await readRegularFileBounded(filePath, maxBytes);
    const current = await statSafeCoverFile(filePath, maxBytes);
    const currentStat = current && expectedSha ? { ...current, verifiedSourceSha256Hex: expectedSha } : current;
    if (!currentStat || computeCoverCacheKey(currentStat) !== computeCoverCacheKey(fileStat) || buffer.length !== fileStat.size) {
      return null;
    }
    if (expectedSha && createHash("sha256").update(buffer).digest("hex") !== expectedSha) {
      return null;
    }
    if (buffer.toString("latin1", 0, 4) !== "RIFF" || buffer.toString("latin1", 8, 12) !== "WEBP") return null;
    const image = probeImageBytes(buffer, COVER_PROBE_OPTIONS);
    if (image.extension !== ".webp") return null;
    const thumbnail = buffer.length > MAX_INLINE_COVER_BYTES
      ? await encodeCoverWebp(buffer, 384, 216, MAX_INLINE_COVER_BYTES)
      : buffer;
    const dataUrl = `data:image/webp;base64,${thumbnail.toString("base64")}`;
    cache.setMemoryCover(fileStat, { extension: ".webp", dataUrl, width: image.width }, false);
    return dataUrl;
  } catch {
    return null;
  }
}

async function persistCoverThumbnail(projectDir: string, candidate: CoverCandidate): Promise<void> {
  try {
    let { extension } = candidate;
    let buffer = candidate.buffer ?? decodeDataUrlBuffer(candidate.dataUrl);
    if (extension === ".jpg") {
      // Also make custom JPEG artwork available to the publisher, which consumes cover.png.
      const png = await tryResizeCoverWithElectron(buffer);
      if (png) {
        buffer = png;
        extension = ".png";
      }
    }
    await writeProjectCoverFile(projectDir, extension, buffer, { onlyIfMissing: true });
  } catch {
    // A cache failure must not prevent the project from appearing in the rail.
  }
}

async function findTemplateCoverCandidate(
  skeletonId: string | undefined,
  templateMediaDirs: readonly string[],
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
  isElectronRuntime = Boolean(process.versions.electron),
): Promise<CoverCandidate | null> {
  const key = typeof skeletonId === "string" ? skeletonId.trim() : "";
  if (!Object.hasOwn(KNOWN_TEMPLATE_COVER_FILES, key)) return null;
  const filename = KNOWN_TEMPLATE_COVER_FILES[key];
  if (!filename) return null;
  for (const dir of templateMediaDirs) {
    const filePath = path.join(dir, filename);
    const candidate = await readSafeImageCandidate(filePath, {
      ...readOpts,
      bundledInAsar: isElectronRuntime && isPathInsideAsarArchive(filePath),
    });
    if (candidate) return candidate;
  }
  return null;
}

async function findGenericAssetCover(
  assetsDir: string,
  assetsListing: DirectoryRegularFiles,
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
): Promise<CoverCandidate | null> {
  const namedFallbacks = [
    "title-backdrop.png",
    "title-backdrop.webp",
    "title-backdrop.jpg",
    "hero-boat.png",
    "hero-glider.png",
    "hero-lantern.png",
    "hero-drone.png",
    "hero-fox.png",
    "hero-trooper.png",
    "hero-mech.png",
    "hero-cube.png",
    "garden-tile.png",
  ];
  for (const name of namedFallbacks) {
    const actual = resolveExistingFilename(assetsListing, name);
    if (!actual) continue;
    const found = await readSafeImageCandidate(path.join(assetsDir, actual), readOpts);
    if (found) return found;
  }

  try {
    const imageFiles: Array<{ full: string; size: number }> = [];
    for (const ent of assetsListing.entries.slice(0, 32)) {
      if (!/\.(png|webp|jpe?g)$/i.test(ent.name)) continue;
      const full = path.join(assetsDir, ent.name);
      const st = await lstat(full).catch(() => null);
      if (st && st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= MAX_IMAGE_BYTES) {
        imageFiles.push({ full, size: st.size });
      }
    }
    imageFiles.sort((a, b) => b.size - a.size);
    for (const item of imageFiles.slice(0, 6)) {
      const found = await readSafeImageCandidate(item.full, readOpts);
      if (found) return found;
    }
  } catch {
    // assets dir absent or unreadable
  }
  return null;
}

export interface ResolveProjectCoverOptions {
  skeletonId?: string;
  templateMediaDirs?: readonly string[];
  persistThumbnail?: boolean;
  coverCacheUserDataDir?: string;
  cache?: RecentProjectsCache;
  coverPurpose?: "home";
  projectId?: string;
  previewRev?: number | null;
  hasLedger?: boolean;
  previewArtifactDigestHex?: string;
  previewSourceRev?: string;
}

interface ActiveRevisionContext {
  readonly hasLedger: boolean;
  readonly projectId?: string;
  readonly previewRev: number | null;
  readonly artifactDigestHex?: string;
  readonly sourceRev?: string;
}

interface ParsedCloudCoverMetaInfo {
  readonly meta: CloudCoverMetadata;
  readonly anchorMs: number;
}

function matchesCanonicalRelativePath(rootDir: string, realFile: string, expectedPosixRel: string): boolean {
  const actualRel = path.relative(rootDir, realFile).split(path.sep).join("/");
  if (process.platform === "win32" || process.platform === "darwin") {
    return actualRel.toLowerCase() === expectedPosixRel.toLowerCase();
  }
  return actualRel === expectedPosixRel;
}

async function readSafeOptionalTextFile(
  canonicalRootDir: string,
  relativePosixPath: string,
  maxBytes: number,
): Promise<string | null> {
  try {
    const targetPath = path.join(canonicalRootDir, ...relativePosixPath.split("/"));
    await assertNoSymlinkPath(targetPath, { leaf: "file" });
    const st = await lstat(targetPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > maxBytes) return null;
    const realFile = await realpath(targetPath);
    if (!matchesCanonicalRelativePath(canonicalRootDir, realFile, relativePosixPath)) return null;
    const bytes = await readRegularFileBounded(targetPath, maxBytes);
    return bytes.toString("utf8");
  } catch {
    return null;
  }
}

async function readCloudCoverMetaInfo(
  canonicalProjectDir: string,
  metaDir: string,
  metaListing: DirectoryRegularFiles | null,
): Promise<ParsedCloudCoverMetaInfo | null> {
  const sidecarName = resolveExistingFilename(metaListing, "cloud-cover.meta.json");
  if (!sidecarName) return null;
  const sidecarPath = path.join(metaDir, sidecarName);
  try {
    await assertNoSymlinkPath(sidecarPath, { leaf: "file" });
    const st = await lstat(sidecarPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_CLOUD_COVER_META_BYTES) {
      return null;
    }
    const realFile = await realpath(sidecarPath);
    if (!matchesCanonicalRelativePath(canonicalProjectDir, realFile, `.pressmake/${sidecarName}`)) {
      return null;
    }
    const raw = await readRegularFileBounded(sidecarPath, MAX_CLOUD_COVER_META_BYTES);
    const meta = parseCloudCoverMetadata(raw.toString("utf8"));
    if (!meta) return null;
    const parsedUpdatedMs = Date.parse(meta.updatedAt);
    const anchorMs = Math.max(st.mtimeMs, Number.isFinite(parsedUpdatedMs) ? parsedUpdatedMs : 0);
    return { meta, anchorMs };
  } catch {
    return null;
  }
}

async function resolveActiveRevisionContext(
  canonicalProjectDir: string,
  metaDir: string,
  metaListing: DirectoryRegularFiles | null,
  options: ResolveProjectCoverOptions,
  cache: RecentProjectsCache,
): Promise<ActiveRevisionContext> {
  if (options.hasLedger !== undefined) {
    return {
      hasLedger: options.hasLedger,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      previewRev: options.previewRev ?? null,
      ...(options.previewArtifactDigestHex ? { artifactDigestHex: options.previewArtifactDigestHex } : {}),
      ...(options.previewSourceRev ? { sourceRev: options.previewSourceRev } : {}),
    };
  }
  const ledgerName = resolveExistingFilename(metaListing, "ledger.sqlite");
  if (!ledgerName) {
    return {
      hasLedger: false,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      previewRev: options.previewRev ?? null,
      ...(options.previewArtifactDigestHex ? { artifactDigestHex: options.previewArtifactDigestHex } : {}),
      ...(options.previewSourceRev ? { sourceRev: options.previewSourceRev } : {}),
    };
  }

  let projectId = typeof options.projectId === "string" && options.projectId.trim() ? options.projectId.trim() : undefined;
  if (!projectId && resolveExistingFilename(metaListing, "project.json")) {
    const rawProj = await readSafeOptionalTextFile(canonicalProjectDir, ".pressmake/project.json", 256 * 1024);
    if (rawProj) {
      try {
        const parsed = JSON.parse(rawProj) as { projectId?: unknown };
        if (typeof parsed.projectId === "string" && parsed.projectId.trim()) {
          projectId = parsed.projectId.trim();
        }
      } catch {
        // ignore malformed project.json
      }
    }
  }
  const ledgerPath = path.join(metaDir, ledgerName);
  if (!projectId) {
    let db: DatabaseSync | null = null;
    try {
      ledgerSignature(ledgerPath);
      db = new DatabaseSync(ledgerPath, { readOnly: true });
      db.exec("PRAGMA trusted_schema = OFF");
      const row = db.prepare("SELECT project_id FROM projects LIMIT 1").get() as { project_id?: unknown } | undefined;
      if (typeof row?.project_id === "string" && row.project_id.trim()) {
        projectId = row.project_id.trim();
      }
    } catch {
      // ignore unreadable ledger
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  if (!projectId) {
    return {
      hasLedger: true,
      previewRev: options.previewRev ?? null,
      ...(options.previewArtifactDigestHex ? { artifactDigestHex: options.previewArtifactDigestHex } : {}),
      ...(options.previewSourceRev ? { sourceRev: options.previewSourceRev } : {}),
    };
  }
  try {
    const stats = cache.readLedgerStatsCached(ledgerPath, projectId, readLedgerQuickStats);
    const previewRev = options.previewRev !== undefined ? options.previewRev : stats.previewRev;
    const matchesLedgerRev = previewRev !== null && previewRev === stats.previewRev;
    return {
      hasLedger: true,
      projectId,
      previewRev,
      ...(options.previewArtifactDigestHex
        ? { artifactDigestHex: options.previewArtifactDigestHex }
        : matchesLedgerRev && stats.previewArtifactDigestHex
          ? { artifactDigestHex: stats.previewArtifactDigestHex }
          : {}),
      ...(options.previewSourceRev
        ? { sourceRev: options.previewSourceRev }
        : matchesLedgerRev && stats.previewSourceRev
          ? { sourceRev: stats.previewSourceRev }
          : {}),
    };
  } catch {
    return {
      hasLedger: false,
      projectId,
      previewRev: options.previewRev ?? null,
      ...(options.previewArtifactDigestHex ? { artifactDigestHex: options.previewArtifactDigestHex } : {}),
      ...(options.previewSourceRev ? { sourceRev: options.previewSourceRev } : {}),
    };
  }
}

async function readCloudCoverEntry(
  metaDir: string,
  metaListing: DirectoryRegularFiles,
  extension: "webp" | "png" | "jpg",
  maxWebpBytes: number,
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
  cache: RecentProjectsCache,
  expectedSha256Hex?: string,
): Promise<string | null> {
  const filename = resolveExistingFilename(metaListing, `cloud-cover.${extension}`);
  if (!filename) return null;
  const filePath = path.join(metaDir, filename);
  if (extension === "webp") {
    return readInlineCloudWebp(filePath, maxWebpBytes, cache, expectedSha256Hex);
  }
  const found = await readSafeImageCandidate(filePath, {
    ...readOpts,
    needBuffer: false,
    ...(expectedSha256Hex ? { expectedSha256Hex } : {}),
  });
  return found?.dataUrl ?? null;
}

async function readAnyPersistedCloudCover(
  metaDir: string,
  metaListing: DirectoryRegularFiles,
  maxWebpBytes: number,
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
  cache: RecentProjectsCache,
): Promise<string | null> {
  for (const filename of CLOUD_COVER_FILENAMES) {
    const ext = filename.endsWith(".webp") ? "webp" : filename.endsWith(".png") ? "png" : "jpg";
    const found = await readCloudCoverEntry(metaDir, metaListing, ext, maxWebpBytes, readOpts, cache);
    if (found) return found;
  }
  return null;
}

async function readSafeWorkspaceRelativeCover(
  canonicalProjectDir: string,
  rawCandidate: string,
  knownTemplateKey: boolean,
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
): Promise<CoverCandidate | null> {
  const normalized = normalizeSafePosterCandidate(rawCandidate);
  if (!normalized) return null;
  const fullPath = path.join(canonicalProjectDir, ...normalized.split("/"));
  try {
    await assertNoSymlinkPath(fullPath, { leaf: "file" });
    const realFile = await realpath(fullPath);
    if (!matchesCanonicalRelativePath(canonicalProjectDir, realFile, normalized)) return null;
  } catch {
    return null;
  }
  return readSafeImageCandidate(fullPath, {
    ...readOpts,
    ...(knownTemplateKey && isCanonicalTitleBackdropPath(normalized)
      ? { minSourceWidth: MIN_CUSTOM_BACKDROP_WIDTH }
      : {}),
  });
}

async function discoverWorkspaceCanonicalCover(
  canonicalProjectDir: string,
  assetsDir: string,
  assetsListing: DirectoryRegularFiles | null,
  knownTemplateKey: boolean,
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
): Promise<CoverCandidate | null> {
  // 1. Manifest-declared poster slot in `src/assets.manifest.json`.
  const rawManifest = await readSafeOptionalTextFile(
    canonicalProjectDir,
    "src/assets.manifest.json",
    MAX_ASSETS_MANIFEST_BYTES,
  );
  for (const declared of extractDeclaredPosterPaths(rawManifest)) {
    const found = await readSafeWorkspaceRelativeCover(canonicalProjectDir, declared, knownTemplateKey, readOpts);
    if (found) return found;
  }

  // 2. Canonical cover paths shared with cloud-cover.ts (`assets/title-backdrop.*`, `assets/images/cover.*`,
  //    `assets/cover.*`, `assets/images/poster.*`, `assets/poster.*`).
  const assetsImagesDir = path.join(assetsDir, "images");
  const assetsImagesListing = assetsListing ? await listRegularFilesInVerifiedDir(assetsImagesDir) : null;
  for (const relPath of CANONICAL_COVER_PATHS) {
    let candidatePath: string | null = null;
    if (relPath.startsWith("assets/images/")) {
      const actual = resolveExistingFilename(assetsImagesListing, relPath.slice("assets/images/".length));
      if (actual) candidatePath = path.join(assetsImagesDir, actual);
    } else if (relPath.startsWith("assets/")) {
      const actual = resolveExistingFilename(assetsListing, relPath.slice("assets/".length));
      if (actual) candidatePath = path.join(assetsDir, actual);
    }
    if (!candidatePath) continue;
    const found = await readSafeImageCandidate(candidatePath, {
      ...readOpts,
      ...(knownTemplateKey && isCanonicalTitleBackdropPath(relPath)
        ? { minSourceWidth: MIN_CUSTOM_BACKDROP_WIDTH }
        : {}),
    });
    if (found) return found;
  }

  // 3. Safe relative `og:image` / `twitter:image` declared in workspace `index.html`.
  const indexHtml = await readSafeOptionalTextFile(canonicalProjectDir, "index.html", MAX_COVER_HTML_BYTES);
  if (indexHtml) {
    for (const metaCandidate of extractMetaImageCandidates(indexHtml)) {
      const found = await readSafeWorkspaceRelativeCover(
        canonicalProjectDir,
        metaCandidate,
        knownTemplateKey,
        readOpts,
      );
      if (found) return found;
    }
  }

  return null;
}

async function discoverSealedRevisionCanonicalCover(
  canonicalProjectDir: string,
  activeRev: ActiveRevisionContext,
  knownTemplateKey: boolean,
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
): Promise<CoverCandidate | null> {
  const digest = activeRev.artifactDigestHex?.trim().toLowerCase();
  if (activeRev.previewRev === null || !digest || !SHA256_HEX_RE.test(digest)) return null;
  const casDir = path.join(canonicalProjectDir, ".pressmake", "cas");
  try {
    await assertNoSymlinkPath(casDir, { leaf: "directory" });
    const store = new LocalCasStore(casDir);
    const [artifact, manifestSource] = await Promise.all([
      store.readSealedArtifactManifest(digest),
      activeRev.sourceRev && SHA256_HEX_RE.test(activeRev.sourceRev)
        ? store.readSourceFile(activeRev.sourceRev, "src/assets.manifest.json").catch(() => null)
        : Promise.resolve(null),
    ]);
    const canonicalFilesDir = await realpath(artifact.filesDir);
    if (!isInsideDir(canonicalProjectDir, canonicalFilesDir)) return null;
    const files = new Map(artifact.manifest.files.map((file) => [file.path, file]));

    const trySealedCandidates = async (candidates: readonly string[]): Promise<CoverCandidate | null> => {
      for (const candidate of candidates) {
        const relative = normalizeSafePosterCandidate(candidate);
        if (!relative) continue;
        const file = files.get(relative);
        if (!file) continue;
        const absFile = path.join(artifact.filesDir, ...file.path.split("/"));
        try {
          await assertNoSymlinkPath(absFile, { leaf: "file" });
          const realFile = await realpath(absFile);
          if (!matchesCanonicalRelativePath(canonicalFilesDir, realFile, file.path)) continue;
        } catch {
          continue;
        }
        const found = await readSafeImageCandidate(absFile, {
          ...readOpts,
          expectedSha256Hex: file.sha256Hex,
          ...(knownTemplateKey && isCanonicalTitleBackdropPath(file.path)
            ? { minSourceWidth: MIN_CUSTOM_BACKDROP_WIDTH }
            : {}),
        });
        if (found) return found;
      }
      return null;
    };

    const direct = await trySealedCandidates([
      ...extractDeclaredPosterPaths(manifestSource),
      ...CANONICAL_COVER_PATHS,
    ]);
    if (direct) return direct;

    const htmlFile =
      files.get("index.html") ??
      (artifact.manifest.entry.toLowerCase().endsWith(".html")
        ? files.get(artifact.manifest.entry)
        : undefined);
    if (htmlFile && htmlFile.bytes > 0 && htmlFile.bytes <= MAX_COVER_HTML_BYTES) {
      const htmlPath = path.join(artifact.filesDir, ...htmlFile.path.split("/"));
      await assertNoSymlinkPath(htmlPath, { leaf: "file" });
      const realHtml = await realpath(htmlPath);
      if (matchesCanonicalRelativePath(canonicalFilesDir, realHtml, htmlFile.path)) {
        const htmlBytes = await readRegularFileBounded(htmlPath, MAX_COVER_HTML_BYTES);
        if (
          htmlBytes.length === htmlFile.bytes &&
          createHash("sha256").update(htmlBytes).digest("hex") === htmlFile.sha256Hex.toLowerCase()
        ) {
          return trySealedCandidates(extractMetaImageCandidates(htmlBytes.toString("utf8")));
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function discoverLegacyDesktopAssetCover(
  assetsDir: string,
  assetsListing: DirectoryRegularFiles | null,
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
): Promise<CoverCandidate | null> {
  if (!assetsListing) return null;
  for (const stem of LEGACY_DESKTOP_ASSET_STEMS) {
    for (const ext of CANONICAL_COVER_RASTER_EXTENSIONS) {
      const actual = resolveExistingFilename(assetsListing, `${stem}.${ext}`);
      if (!actual) continue;
      const found = await readSafeImageCandidate(path.join(assetsDir, actual), readOpts);
      if (found) return found;
    }
  }
  return null;
}

interface VerifiedEvidenceFrameRef {
  rawPath: string;
  sha256Hex: string;
}

function selectDesktopEvidenceFrame(
  evidence: PlaytestEvidence,
  expectedArtifactDigestHex: string,
): VerifiedEvidenceFrameRef | null {
  const expectedDigest = expectedArtifactDigestHex.toLowerCase();
  const assessment = evidence.visualAssessment;
  if (
    assessment &&
    assessment.artifactDigestHex.toLowerCase() === expectedDigest &&
    Array.isArray(assessment.viewportEvidence)
  ) {
    const desktopVp = assessment.viewportEvidence.find((vp) => vp.viewportId === "desktop");
    if (desktopVp?.action?.path && desktopVp.action.sha256Hex) {
      return { rawPath: desktopVp.action.path, sha256Hex: desktopVp.action.sha256Hex.toLowerCase() };
    }
    if (desktopVp?.playing?.path && desktopVp.playing.sha256Hex) {
      return { rawPath: desktopVp.playing.path, sha256Hex: desktopVp.playing.sha256Hex.toLowerCase() };
    }
  }

  const passedDesktop = evidence.assertions.filter(
    (assertion): assertion is typeof assertion & { screenshotPath: string; screenshotSha256Hex: string } =>
      assertion.passed === true &&
      assertion.viewportId === "desktop" &&
      typeof assertion.screenshotPath === "string" &&
      assertion.screenshotPath.trim().length > 0 &&
      typeof assertion.screenshotSha256Hex === "string" &&
      assertion.screenshotSha256Hex.trim().length > 0,
  );
  if (passedDesktop.length === 0) return null;
  const preferred =
    passedDesktop.find((assertion) => /(?:action|playing|gameplay|fast_smoke_render)/i.test(assertion.id)) ??
    passedDesktop[0]!;
  return {
    rawPath: preferred.screenshotPath,
    sha256Hex: preferred.screenshotSha256Hex.toLowerCase(),
  };
}

async function resolveEvidenceScreenshotPath(
  canonicalProjectDir: string,
  realEvidenceRoot: string,
  rawPath: string,
): Promise<string | null> {
  if (typeof rawPath !== "string" || /[\x00-\x1f]/.test(rawPath)) return null;
  const normalizedInput = rawPath.replace(/\\/g, "/").trim();
  if (!normalizedInput || !/\.png$/i.test(normalizedInput)) return null;

  const storeRoot = path.join(canonicalProjectDir, ".pressmake", "cas");
  let chosen: string | null = null;
  if (!path.isAbsolute(rawPath) && !/^[a-zA-Z]:[\\/]/.test(rawPath) && !normalizedInput.startsWith("/")) {
    const fromStore = path.resolve(storeRoot, normalizedInput);
    if (isInsideDir(realEvidenceRoot, fromStore)) {
      chosen = fromStore;
    } else {
      const fromEvidence = path.resolve(realEvidenceRoot, normalizedInput);
      if (isInsideDir(realEvidenceRoot, fromEvidence)) {
        chosen = fromEvidence;
      }
    }
  } else {
    const directAbs = path.resolve(rawPath);
    if (isInsideDir(realEvidenceRoot, directAbs)) {
      chosen = directAbs;
    } else if (extractEvidenceRetentionTopDir(rawPath)) {
      const legacyMarker = /\/\.pressmake\/cas\/evidence\/(.+)$/i.exec(normalizedInput);
      if (legacyMarker?.[1]) {
        const rerooted = path.resolve(realEvidenceRoot, legacyMarker[1]);
        if (isInsideDir(realEvidenceRoot, rerooted)) {
          chosen = rerooted;
        }
      }
    }
  }
  if (!chosen) return null;
  try {
    await assertNoSymlinkPath(chosen, { leaf: "file" });
    const realFile = await realpath(chosen);
    return isInsideDir(realEvidenceRoot, realFile) ? realFile : null;
  } catch {
    return null;
  }
}

async function readVerifiedEvidenceCover(
  file: string,
  expectedSha256Hex: string,
  options: Omit<ReadSafeImageOptions, "bundledInAsar">,
): Promise<CoverCandidate | null> {
  const cache = options.cache ?? sharedRecentProjectsCache;
  const normalizedSha = expectedSha256Hex.toLowerCase();
  try {
    const baseStat = await statSafeCoverFile(file, MAX_EVIDENCE_COVER_SOURCE_BYTES, false);
    if (!baseStat) return null;
    const fileStat: CoverFileStat = {
      ...baseStat,
      verifiedSourceSha256Hex: normalizedSha,
    };

    const memHit = cache.getMemoryCover(fileStat, false);
    if (memHit) return { ...memHit };

    if (options.coverCacheUserDataDir && fileStat.size > MAX_PERSISTED_PNG_BYTES) {
      const diskHit = await cache.readDiskThumbnail(
        options.coverCacheUserDataDir,
        fileStat,
        MAX_PERSISTED_PNG_BYTES,
        COVER_PROBE_OPTIONS,
      );
      if (diskHit) {
        cache.setMemoryCover(fileStat, diskHit, false);
        return { ...diskHit };
      }
    }

    const rawBuf = await readRegularFileBounded(file, MAX_EVIDENCE_COVER_SOURCE_BYTES);
    const currentBase = await statSafeCoverFile(file, MAX_EVIDENCE_COVER_SOURCE_BYTES, false);
    if (
      !currentBase ||
      computeCoverCacheKey({ ...currentBase, verifiedSourceSha256Hex: normalizedSha }) !== computeCoverCacheKey(fileStat) ||
      rawBuf.length !== fileStat.size
    ) {
      return null;
    }

    const actualSha = createHash("sha256").update(rawBuf).digest("hex");
    if (actualSha !== normalizedSha) return null;

    const meta = probeImageBytes(rawBuf, COVER_PROBE_OPTIONS);
    if (meta.extension !== ".png") return null;

    let decoded: DecodedRgbaImage | null = null;
    try {
      decoded = decodePngRgba(rawBuf);
    } catch {
      decoded = null;
    }

    let outBuf = rawBuf;
    let wasResized = false;
    if (rawBuf.byteLength > MAX_PERSISTED_PNG_BYTES) {
      const thumbnail = decoded ? encodeCoverThumbnail(decoded) : await tryResizeCoverWithElectron(rawBuf);
      if (!thumbnail || thumbnail.byteLength > MAX_INLINE_COVER_BYTES) return null;
      outBuf = thumbnail;
      wasResized = true;
    } else if (!decoded) {
      const fallback = await tryResizeCoverWithElectron(rawBuf);
      if (!fallback || fallback.byteLength > MAX_INLINE_COVER_BYTES) return null;
      outBuf = fallback;
      wasResized = true;
    }

    if (outBuf.byteLength > MAX_INLINE_COVER_BYTES) return null;
    const entry: CachedCoverEntry = {
      extension: ".png",
      dataUrl: `data:image/png;base64,${outBuf.toString("base64")}`,
      width: meta.width,
    };
    cache.setMemoryCover(fileStat, entry, false);
    if (wasResized && options.coverCacheUserDataDir) {
      await cache.writeDiskThumbnail(options.coverCacheUserDataDir, fileStat, outBuf);
    }
    return { ...entry };
  } catch {
    return null;
  }
}

async function resolveHomeEvidenceCoverDataUrl(
  canonicalProjectDir: string,
  options: ResolveProjectCoverOptions,
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
): Promise<string | null> {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  const previewRev = options.previewRev;
  if (!projectId || typeof previewRev !== "number" || !Number.isSafeInteger(previewRev) || previewRev < 1) {
    return null;
  }
  const ledgerPath = path.join(canonicalProjectDir, ".pressmake", "ledger.sqlite");
  const evidenceDir = path.join(canonicalProjectDir, ".pressmake", "cas", "evidence");
  let row:
    | {
        preview_rev: number;
        revision: number;
        rev_project_id: string;
        rev_artifact_digest_hex: string;
        evidence_id: string;
        ev_project_id: string;
        ev_artifact_digest_hex: string;
        evidence_json: string;
      }
    | undefined;
  let db: DatabaseSync | null = null;
  let signature: string;
  try {
    signature = ledgerSignature(ledgerPath);
    db = new DatabaseSync(ledgerPath, { readOnly: true });
    db.exec("PRAGMA trusted_schema = OFF");
    row = db
      .prepare(`
        SELECT
          p.preview_rev AS preview_rev,
          r.revision AS revision,
          r.project_id AS rev_project_id,
          r.artifact_digest_hex AS rev_artifact_digest_hex,
          r.evidence_id AS evidence_id,
          pe.project_id AS ev_project_id,
          pe.artifact_digest_hex AS ev_artifact_digest_hex,
          pe.evidence_json AS evidence_json
        FROM projects p
        JOIN revisions r
          ON r.project_id = p.project_id
         AND r.revision = p.preview_rev
        JOIN playtest_evidence pe
          ON pe.evidence_id = r.evidence_id
         AND pe.project_id = r.project_id
         AND pe.artifact_digest_hex = r.artifact_digest_hex
        WHERE p.project_id = ?
          AND p.preview_rev = ?
          AND length(CAST(pe.evidence_json AS BLOB)) <= ?
        LIMIT 1
      `)
      .get(projectId, previewRev, MAX_EVIDENCE_COVER_JSON_BYTES) as typeof row;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }

  if (
    !row ||
    row.preview_rev !== previewRev ||
    row.revision !== previewRev ||
    row.rev_project_id !== projectId ||
    row.ev_project_id !== projectId ||
    typeof row.rev_artifact_digest_hex !== "string" ||
    typeof row.ev_artifact_digest_hex !== "string" ||
    row.rev_artifact_digest_hex.toLowerCase() !== row.ev_artifact_digest_hex.toLowerCase() ||
    typeof row.evidence_json !== "string"
  ) {
    return null;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(row.evidence_json);
  } catch {
    return null;
  }
  const parsedEvidence = PlaytestEvidenceSchema.safeParse(parsedJson);
  if (!parsedEvidence.success) return null;
  const evidence = parsedEvidence.data;
  if (
    evidence.evidenceId !== row.evidence_id ||
    evidence.artifactDigestHex.toLowerCase() !== row.rev_artifact_digest_hex.toLowerCase()
  ) {
    return null;
  }

  const candidate = selectDesktopEvidenceFrame(evidence, row.rev_artifact_digest_hex);
  if (!candidate) return null;

  let realEvidenceRoot: string;
  try {
    await assertNoSymlinkPath(evidenceDir, { leaf: "directory" });
    realEvidenceRoot = await realpath(evidenceDir);
    if (!isInsideDir(canonicalProjectDir, realEvidenceRoot)) return null;
  } catch {
    return null;
  }

  const resolvedFile = await resolveEvidenceScreenshotPath(
    canonicalProjectDir,
    realEvidenceRoot,
    candidate.rawPath,
  );
  if (!resolvedFile) return null;

  const cover = await readVerifiedEvidenceCover(resolvedFile, candidate.sha256Hex, {
    ...readOpts,
    needBuffer: false,
  });
  if (!cover) return null;
  try {
    return ledgerSignature(ledgerPath) === signature ? cover.dataUrl : null;
  } catch {
    return null;
  }
}

export async function resolveProjectCoverDataUrl(
  projectDir: string,
  options: ResolveProjectCoverOptions = {},
): Promise<string | null> {
  projectDir = path.resolve(projectDir);
  let canonicalProjectDir: string;
  try {
    await assertNoSymlinkPath(projectDir, { leaf: "directory" });
    canonicalProjectDir = await realpath(projectDir);
  } catch {
    return null;
  }
  const isHomePurpose = options.coverPurpose === "home";
  const cache = options.cache ?? sharedRecentProjectsCache;
  const persist = !isHomePurpose && options.persistThumbnail !== false;
  const userDataDir = options.coverCacheUserDataDir;
  const canonicalUserDataDir = userDataDir ? await realpath(userDataDir).catch(() => userDataDir) : undefined;
  const cacheInsideProject = Boolean(
    userDataDir &&
      (projectContainsCoverCache(projectDir, userDataDir) ||
        projectContainsCoverCache(canonicalProjectDir, canonicalUserDataDir!)),
  );
  const readOpts: Omit<ReadSafeImageOptions, "bundledInAsar"> = {
    cache,
    ...(userDataDir && !cacheInsideProject ? { coverCacheUserDataDir: userDataDir } : {}),
    needBuffer: persist,
  };

  // 1. Inspect persisted covers inside `.pressmake/` and validate `.pressmake/cloud-cover.meta.json`
  //    against the active revision so stale revision captures never shadow newer project artwork.
  const metaDir = path.join(canonicalProjectDir, ".pressmake");
  const metaListing = await listRegularFilesInVerifiedDir(metaDir);
  const activeRev = await resolveActiveRevisionContext(
    canonicalProjectDir,
    metaDir,
    metaListing,
    options,
    cache,
  );
  const cloudMetaInfo = await readCloudCoverMetaInfo(canonicalProjectDir, metaDir, metaListing);

  let cloudFreshness: CloudCoverFreshness | null = cloudMetaInfo
    ? classifyCloudCoverMetadata(cloudMetaInfo.meta, activeRev)
    : null;
  if (cloudMetaInfo && cloudFreshness === "fresh" && cloudMetaInfo.meta.source === "poster" && cloudMetaInfo.meta.posterPath) {
    const safePoster = normalizeSafePosterCandidate(cloudMetaInfo.meta.posterPath);
    if (safePoster) {
      const posterPath = path.join(canonicalProjectDir, ...safePoster.split("/"));
      const posterStat = await lstat(posterPath).catch(() => null);
      if (posterStat?.isFile() && !posterStat.isSymbolicLink() && posterStat.mtimeMs > cloudMetaInfo.anchorMs + 1_000) {
        cloudFreshness = "stale";
      }
    }
  }

  let staleCloudCoverFallback: (() => Promise<string | null>) | null = null;
  let freshStageAutoFallback: (() => Promise<string | null>) | null = null;
  let staleMirrorCoverFallback: (() => Promise<string | null>) | null = null;

  if (metaListing) {
    if (cloudMetaInfo) {
      const { meta, anchorMs } = cloudMetaInfo;
      const readMetaCloudCover = () =>
        readCloudCoverEntry(
          metaDir,
          metaListing,
          meta.extension,
          CLOUD_LIMITS.maxCoverBytes,
          readOpts,
          cache,
          meta.coverSha256Hex,
        );
      if (cloudFreshness === "authoritative" || cloudFreshness === "fresh") {
        const currentCloud = await readMetaCloudCover();
        if (currentCloud) return currentCloud;
      } else if (cloudFreshness === "fresh_stage_auto") {
        freshStageAutoFallback = readMetaCloudCover;
      } else {
        staleCloudCoverFallback = readMetaCloudCover;
      }

      // If `.pressmake/cover.*` was written by an explicit capture significantly after the stale/auto
      // cloud-cover sidecar, honor it immediately; otherwise treat it as a stale thumbnail mirror.
      const mirrorCutoffMs = anchorMs + STALE_COVER_MIRROR_WINDOW_MS;
      const demotedCoverPaths: string[] = [];
      for (const filename of PROJECT_COVER_FILENAMES) {
        const actual = resolveExistingFilename(metaListing, filename);
        if (!actual) continue;
        const fullPath = path.join(metaDir, actual);
        const st = await lstat(fullPath).catch(() => null);
        if (!st?.isFile() || st.isSymbolicLink()) continue;
        if (st.mtimeMs > mirrorCutoffMs) {
          const found = await readSafeImageCandidate(fullPath, { ...readOpts, needBuffer: false });
          if (found) return found.dataUrl;
        } else {
          demotedCoverPaths.push(fullPath);
        }
      }
      if (demotedCoverPaths.length > 0) {
        staleMirrorCoverFallback = async () => {
          for (const fullPath of demotedCoverPaths) {
            const found = await readSafeImageCandidate(fullPath, { ...readOpts, needBuffer: false });
            if (found) return found.dataUrl;
          }
          return null;
        };
      }
    } else {
      // Missing or malformed `cloud-cover.meta.json`: unbound legacy cloud-cover files remain
      // immediate priority on draft/ledger-less fixtures, but yield to discovered canonical posters
      // once a project has a sealed active revision (matching `cloud-cover-files.ts`).
      const hasUnboundCloudCover = CLOUD_COVER_FILENAMES.some((name) =>
        Boolean(resolveExistingFilename(metaListing, name)),
      );
      if (!activeRev.hasLedger || activeRev.previewRev === null) {
        const unbound = await readAnyPersistedCloudCover(
          metaDir,
          metaListing,
          MAX_INLINE_COVER_BYTES,
          readOpts,
          cache,
        );
        if (unbound) return unbound;
        for (const filename of PROJECT_COVER_FILENAMES) {
          const actual = resolveExistingFilename(metaListing, filename);
          if (!actual) continue;
          const found = await readSafeImageCandidate(path.join(metaDir, actual), {
            ...readOpts,
            needBuffer: false,
          });
          if (found) return found.dataUrl;
        }
      } else {
        if (hasUnboundCloudCover) {
          staleCloudCoverFallback = () =>
            readAnyPersistedCloudCover(metaDir, metaListing, MAX_INLINE_COVER_BYTES, readOpts, cache);
        }
        // Without a cloud-cover sidecar, explicit `.pressmake/cover.*` (e.g. `saveProjectCover`)
        // stays priority unless paired with an unbound cloud-cover from the same write window.
        let unboundAnchorMs: number | null = null;
        if (hasUnboundCloudCover) {
          for (const name of CLOUD_COVER_FILENAMES) {
            const actual = resolveExistingFilename(metaListing, name);
            if (!actual) continue;
            const st = await lstat(path.join(metaDir, actual)).catch(() => null);
            if (st?.isFile() && !st.isSymbolicLink()) {
              unboundAnchorMs = Math.max(unboundAnchorMs ?? 0, st.mtimeMs);
            }
          }
        }
        const demotedCoverPaths: string[] = [];
        for (const filename of PROJECT_COVER_FILENAMES) {
          const actual = resolveExistingFilename(metaListing, filename);
          if (!actual) continue;
          const fullPath = path.join(metaDir, actual);
          const st = await lstat(fullPath).catch(() => null);
          if (!st?.isFile() || st.isSymbolicLink()) continue;
          if (unboundAnchorMs !== null && st.mtimeMs <= unboundAnchorMs + STALE_COVER_MIRROR_WINDOW_MS) {
            demotedCoverPaths.push(fullPath);
            continue;
          }
          const found = await readSafeImageCandidate(fullPath, { ...readOpts, needBuffer: false });
          if (found) return found.dataUrl;
        }
        if (demotedCoverPaths.length > 0) {
          staleMirrorCoverFallback = async () => {
            for (const fullPath of demotedCoverPaths) {
              const found = await readSafeImageCandidate(fullPath, { ...readOpts, needBuffer: false });
              if (found) return found.dataUrl;
            }
            return null;
          };
        }
      }
    }
  }

  const knownTemplateKey = Object.hasOwn(KNOWN_TEMPLATE_COVER_FILES, options.skeletonId?.trim() ?? "");
  const assetsDir = path.join(canonicalProjectDir, "assets");
  // Single `readdir(assets)` reused for canonical discovery, legacy stems, and generic fallback.
  const assetsListing = await listRegularFilesInVerifiedDir(assetsDir);

  // 2. Canonical cover / poster artwork shared with `cloud-cover.ts`:
  //    workspace (`assets.manifest.json` -> `assets/title-backdrop.*` -> `assets/images/cover.*` ->
  //    `assets/cover.*` -> `assets/images/poster.*` -> `assets/poster.*` -> safe `og:image`/`twitter:image`),
  //    then active sealed revision fallback, then legacy desktop asset stems.
  const discoveredCover =
    (await discoverWorkspaceCanonicalCover(
      canonicalProjectDir,
      assetsDir,
      assetsListing,
      knownTemplateKey,
      readOpts,
    )) ??
    (await discoverSealedRevisionCanonicalCover(
      canonicalProjectDir,
      activeRev,
      knownTemplateKey,
      readOpts,
    )) ??
    (await discoverLegacyDesktopAssetCover(assetsDir, assetsListing, readOpts));
  if (discoveredCover) {
    if (persist) await persistCoverThumbnail(canonicalProjectDir, discoveredCover);
    return discoveredCover.dataUrl;
  }

  // 2.5. Fresh current-revision `stage_auto` cloud cover when the revision has no game poster.
  if (freshStageAutoFallback) {
    const stageAutoCover = await freshStageAutoFallback();
    if (stageAutoCover) return stageAutoCover;
  }

  // 3. In Home mode, prefer verified desktop playtest evidence for the active `previewRev`
  //    before falling back to stale covers or built-in template artwork. Never write project files in Home mode.
  if (isHomePurpose) {
    const evidenceCover = await resolveHomeEvidenceCoverDataUrl(canonicalProjectDir, options, readOpts);
    if (evidenceCover) return evidenceCover;
  }

  // 4. Graceful fallback to stale/unbound persisted covers when the newer revision has neither
  //    a discovered poster/cover nor verified gameplay evidence (never regress to blank gradient).
  if (staleCloudCoverFallback) {
    const staleCloud = await staleCloudCoverFallback();
    if (staleCloud) return staleCloud;
  }
  if (staleMirrorCoverFallback) {
    const staleMirror = await staleMirrorCoverFallback();
    if (staleMirror) return staleMirror;
  }

  // 5. Built-in known template 16:9 artwork matched by `skeletonId` (never applied to blank projects).
  const mediaDirs = options.templateMediaDirs ?? getDefaultTemplateMediaDirs();
  const templateCover = await findTemplateCoverCandidate(options.skeletonId, mediaDirs, readOpts);
  if (templateCover) {
    if (persist) await persistCoverThumbnail(canonicalProjectDir, templateCover);
    return templateCover.dataUrl;
  }

  // Home recent cards never borrow arbitrary sprite/generic asset parts; pure blank or unmapped
  // projects without explicit/evidence covers return null to render calm procedural art.
  if (isHomePurpose) {
    return null;
  }

  // 6. Fallback to any remaining project hero/asset cover image inside `assets/` (non-Home modes).
  const assetFallback = assetsListing ? await findGenericAssetCover(assetsDir, assetsListing, readOpts) : null;
  if (assetFallback) {
    if (persist) await persistCoverThumbnail(canonicalProjectDir, assetFallback);
    return assetFallback.dataUrl;
  }

  return null;
}

interface InspectedProjectRecord {
  summary: ManagedProjectSummary;
  explicitSkeletonId?: string;
  hasLedger?: boolean;
  previewArtifactDigestHex?: string;
  previewSourceRev?: string;
}

async function inspectProjectDir(
  dir: string,
  isExternal: boolean,
  cache: RecentProjectsCache,
  metadataOnly: boolean,
): Promise<InspectedProjectRecord | null> {
  const projJsonPath = path.join(dir, ".pressmake", "project.json");
  try {
    await assertNoSymlinkPath(dir, { leaf: "directory" });
    const directory = await lstat(dir, { bigint: true });
    const canonicalDir = await realpath(dir);
    const canonical = await lstat(canonicalDir, { bigint: true });
    if (!directory.isDirectory() || canonical.dev !== directory.dev || canonical.ino !== directory.ino) return null;
    const raw = await readRegularFileBounded(projJsonPath, 256 * 1024);
    const st = await lstat(projJsonPath);
    const parsed = JSON.parse(raw.toString("utf8")) as {
      projectId?: string;
      name?: string;
      engineId?: string;
      skeletonId?: string;
      updatedAt?: string;
      createdAt?: string;
    };
    if (typeof parsed.projectId !== "string" || typeof parsed.name !== "string") return null;
    const ledgerPath = path.join(canonicalDir, ".pressmake", "ledger.sqlite");
    let ledgerStats: LedgerQuickStats | undefined;
    let hasLedger = false;
    if (!metadataOnly) {
      try {
        ledgerStats = cache.readLedgerStatsCached(ledgerPath, parsed.projectId, readLedgerQuickStats);
        hasLedger = true;
      } catch {
        ledgerStats = { previewRev: null, revisionCount: 0 };
      }
    }
    const explicitSkeletonId = typeof parsed.skeletonId === "string" ? parsed.skeletonId.trim() : undefined;
    return {
      summary: {
        projectId: parsed.projectId,
        name: ledgerStats?.name ?? parsed.name,
        engineId: parsed.engineId ?? "phaser-2d",
        skeletonId: parsed.skeletonId ?? "sunlit-cove",
        workspaceDir: canonicalDir,
        updatedAt:
          ledgerStats?.updatedAt ??
          parsed.updatedAt ??
          parsed.createdAt ??
          new Date(st.mtimeMs).toISOString(),
        ...(ledgerStats ? { previewRev: ledgerStats.previewRev, revisionCount: ledgerStats.revisionCount } : {}),
        isExternal,
        missing: false,
        coverDataUrl: null,
      },
      ...(explicitSkeletonId ? { explicitSkeletonId } : {}),
      ...(!metadataOnly ? { hasLedger } : {}),
      ...(ledgerStats?.previewArtifactDigestHex ? { previewArtifactDigestHex: ledgerStats.previewArtifactDigestHex } : {}),
      ...(ledgerStats?.previewSourceRev ? { previewSourceRev: ledgerStats.previewSourceRev } : {}),
    };
  } catch {
    return null;
  }
}

export interface ListAllProjectsParams {
  canonicalManagedRoot: string;
  recentStore: RecentProjectsStore;
  templateMediaDirs?: readonly string[];
  persistCoverThumbnails?: boolean;
  includeDiskBytes?: boolean;
  bypassDiskBytesCache?: boolean;
  coverLimit?: number;
  coverPurpose?: "home";
  metadataOnly?: boolean;
  coverCacheUserDataDir?: string;
  cache?: RecentProjectsCache;
}

export async function listAllProjects(
  params: ListAllProjectsParams,
): Promise<{ projects: ManagedProjectSummary[]; validExternalDirs: string[] }> {
  const byDir = new Map<string, InspectedProjectRecord>();
  const validExternalDirs: string[] = [];
  const isHomePurpose = params.coverPurpose === "home";
  const includeDiskBytes = isHomePurpose ? false : params.includeDiskBytes !== false;
  const metadataOnly = !isHomePurpose && !includeDiskBytes && params.coverLimit === 0 && params.metadataOnly === true;
  const persistCoverThumbnails = !isHomePurpose && params.persistCoverThumbnails === true;
  const cache = params.cache ?? sharedRecentProjectsCache;
  const SCAN_CONCURRENCY = 6;

  // 1. Scan managed project metadata with bounded concurrency.
  const managedEntries = await readdir(params.canonicalManagedRoot, { withFileTypes: true }).catch(
    () => [],
  );
  const candidateDirs = managedEntries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => path.join(params.canonicalManagedRoot, entry.name));
  const managedRecords = await runWithConcurrency(
    candidateDirs,
    SCAN_CONCURRENCY,
    (dir) => inspectProjectDir(dir, false, cache, metadataOnly),
  );
  for (const record of managedRecords) {
    if (record) {
      byDir.set(normKey(record.summary.workspaceDir), record);
    }
  }

  // 2. Merge persisted recent projects (including external directories) with bounded concurrency.
  const recents = await params.recentStore.readEntries();
  const seenRecentKeys = new Set<string>();
  const pendingRecents: Array<{ rec: RecentProjectRecord; key: string; isExt: boolean }> = [];
  for (const rec of recents) {
    const key = normKey(rec.workspaceDir);
    if (byDir.has(key) || seenRecentKeys.has(key)) continue;
    seenRecentKeys.add(key);
    const isExt = !isInsideDir(params.canonicalManagedRoot, rec.workspaceDir);
    pendingRecents.push({ rec, key, isExt });
  }
  const recentResults = await runWithConcurrency(
    pendingRecents,
    SCAN_CONCURRENCY,
    ({ rec, isExt }) => inspectProjectDir(rec.workspaceDir, isExt, cache, metadataOnly),
  );
  for (let i = 0; i < pendingRecents.length; i++) {
    const { rec, key, isExt } = pendingRecents[i]!;
    const inspected = recentResults[i];
    if (inspected) {
      const canonKey = normKey(inspected.summary.workspaceDir);
      if (!byDir.has(canonKey)) {
        byDir.set(canonKey, inspected);
        if (isExt) validExternalDirs.push(inspected.summary.workspaceDir);
      }
    } else if (isExt) {
      byDir.set(key, {
        summary: {
          projectId: rec.projectId,
          name: rec.name,
          engineId: rec.engineId,
          skeletonId: rec.skeletonId,
          workspaceDir: rec.workspaceDir,
          updatedAt: rec.updatedAt,
          previewRev: null,
          revisionCount: 0,
          ...(includeDiskBytes ? { diskBytes: 0 } : {}),
          isExternal: true,
          missing: true,
          coverDataUrl: null,
        },
      });
    }
  }

  // 3. Sort by recency first, then resolve covers only for the top `coverLimit` non-missing projects.
  const sorted = [...byDir.values()]
    .sort((a, b) =>
      a.summary.updatedAt < b.summary.updatedAt ? 1 : a.summary.updatedAt > b.summary.updatedAt ? -1 : 0,
    )
    .slice(0, MAX_RECENT_PROJECTS);

  const nonMissing = sorted.filter((record) => !record.summary.missing);
  const effectiveCoverLimit = isHomePurpose
    ? Math.min(Math.max(0, params.coverLimit ?? 4), 4)
    : params.coverLimit;
  const coverTargets =
    effectiveCoverLimit !== undefined ? nonMissing.slice(0, Math.max(0, effectiveCoverLimit)) : nonMissing;

  const coverTargetSet = new Set(coverTargets);
  const userDataDir = params.coverCacheUserDataDir;
  const cacheIsInsideProject = userDataDir && [...byDir.values()].some(({ summary }) =>
    !summary.missing && projectContainsCoverCache(summary.workspaceDir, userDataDir),
  );
  const projects = await runWithConcurrency(sorted, SCAN_CONCURRENCY, async (record) => {
    const { summary } = record;
    if (summary.missing) return summary;
    const cover = coverTargetSet.has(record) ? resolveProjectCoverDataUrl(summary.workspaceDir, {
      ...(record.explicitSkeletonId ? { skeletonId: record.explicitSkeletonId } : {}),
      ...(params.templateMediaDirs ? { templateMediaDirs: params.templateMediaDirs } : {}),
      persistThumbnail: persistCoverThumbnails,
      projectId: summary.projectId,
      previewRev: summary.previewRev ?? null,
      ...(record.hasLedger !== undefined ? { hasLedger: record.hasLedger } : {}),
      ...(record.previewArtifactDigestHex ? { previewArtifactDigestHex: record.previewArtifactDigestHex } : {}),
      ...(record.previewSourceRev ? { previewSourceRev: record.previewSourceRev } : {}),
      ...(isHomePurpose ? { coverPurpose: "home" as const } : {}),
      ...(userDataDir && !cacheIsInsideProject ? { coverCacheUserDataDir: userDataDir } : {}),
      cache,
    }) : null;
    const [coverDataUrl, diskBytes] = await Promise.all([
      cover,
      includeDiskBytes
        ? cache.readDiskBytesCached(summary.workspaceDir, undefined, {
            bypassCache: params.bypassDiskBytesCache === true,
          })
        : undefined,
    ]);
    return { ...summary, coverDataUrl, ...(diskBytes !== undefined ? { diskBytes } : {}) };
  });

  return { projects, validExternalDirs };
}
