import { constants as fsConstants, linkSync, lstatSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  CLOUD_LIMITS,
  detectBlockedSecretFilePath,
  scanTextForSecrets,
  validateSafeRelativeArtifactPath,
} from "@pressmake/cloud-contract";
import {
  WorkspaceEditConflictError,
  assertLocalNonNetworkRoot,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  ensureParentDirsNoSymlink,
  inspectGlbBufferAsync,
  isOutsideRoot,
  probeAmbientCgTextureBytes,
  probeImageBytes,
  readGlbDocument,
  renameWithWindowsRetry,
} from "@pressmake/core";
import {
  AUDIO_ASSET_EXTENSIONS,
  assertTrackedSourcePath,
  canonicalJson,
  isIgnoredSourceEntry,
  isOfflineArtSourceEntry,
  isOfflineArtSourcePath,
} from "@pressmake/protocol";
import { decodeUtf8, isOfflineBlendMaster, probeAudioAsset, sha256Hex } from "@pressmake/protocol/node";

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK;

const SAFE_ASCII_PRINTABLE_RE = /^[\x21-\x7e]+$/;
const ALLOWED_UNICODE_SEGMENT_RE = /^[\p{L}\p{M}\p{Nd}._@ -]+$/u;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*\.|$)/i;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const URL_SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_OR_BIDI_RE =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/u;
const VARIANT_SEPARATOR_RE = /[\u2044\u2215\u2216\u29F5\u29F8\u29F9\uFE68\uFF0F\uFF3C]/;
const RESERVED_GENERATED_ASSET_RE = /^assets\/(?:main\.js|style\.css|worker-[a-z0-9-]+\.(?:js|css))$/i;
const WEB_ASSET_IMPORT_ENGINES = new Set(["phaser-2d", "three-3d"]);
const KTX2_MAGIC = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
const WOFF2_MAGIC = Buffer.from([0x77, 0x4f, 0x46, 0x32]);
const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

export const IMPORTABLE_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".avif",
  ".ktx2",
  ".svg",
  ".wav",
  ".mp3",
  ".ogg",
  ".flac",
  ".m4a",
  ".webm",
  ".glb",
  ".gltf",
  ".hdr",
  ".exr",
  ".woff2",
]);

// Lowercasing alone misses e.g. sharp S and the two lowercase Greek sigmas.
// Keep this comparison key separate from the NFC spelling used for hashes and URLs.
function collisionKey(relative: string): string {
  return relative.normalize("NFKC").toLowerCase().toUpperCase().normalize("NFKC").toLowerCase();
}

export type AssetImportErrorCode =
  | "PATH_UNSAFE"
  | "SECRET_FILE_BLOCKED"
  | "EXTENSION_NOT_ALLOWED"
  | "MEDIA_FORMAT_MISMATCH"
  | "EXTERNAL_GLB_DEPENDENCY"
  | "PATH_COLLISION"
  | "OVERWRITE_FORBIDDEN"
  | "SYMLINK_FORBIDDEN"
  | "LIMIT_EXCEEDED"
  | "UNSUPPORTED_FILE_TYPE"
  | "UNPROVABLE_REFERENCE"
  | "INVALID_REFERENCE_ENCODING";

export class AssetImportPathError extends Error {
  readonly code: AssetImportErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: AssetImportErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "AssetImportPathError";
    this.code = code;
    if (details) this.details = details;
  }
}

export interface SourceFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly sha256Hex: string;
}

export interface VerifiedMediaInfo {
  readonly verifiedExt: string; // lowercase without leading dot, e.g. "png", "mp3", "glb"
  readonly mediaType: string;
  readonly declaredExt: string; // lowercase with leading dot, e.g. ".png"
}

export interface AssetImportCandidateInput {
  readonly rawRelPath: string;
  readonly bytes: Buffer;
  readonly identity?: Omit<SourceFileIdentity, "sha256Hex"> & { readonly sha256Hex?: string };
  readonly sourceScope?: "assets" | "public" | "user-target";
}

export interface PlannedAssetImportEntry {
  readonly rawRelPath: string;
  readonly nfcRelPath: string;
  readonly nfkcLowerPath: string;
  readonly displayName: string;
  readonly targetRelPath: string;
  readonly verifiedExt: string;
  readonly mediaType: string;
  readonly byteSha256: string;
  readonly bytes: number;
  readonly sourceScope: "assets" | "public" | "user-target";
  readonly identity?: SourceFileIdentity;
  readonly payload: Buffer;
}

export interface AssetImportPlan {
  readonly entries: readonly PlannedAssetImportEntry[];
  readonly byRawRelPath: ReadonlyMap<string, PlannedAssetImportEntry>;
  readonly byNfcRelPath: ReadonlyMap<string, PlannedAssetImportEntry>;
  readonly byTargetRelPath: ReadonlyMap<string, PlannedAssetImportEntry>;
}

export interface AssetImportPlanLimits {
  readonly maxSingleFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxFiles?: number;
  readonly maxPathLength?: number;
  readonly maxPathDepth?: number;
}

// Local desktop workspaces allow high-fidelity assets beyond cloud 15 MiB / 100 MiB caps;
// cloud publishing enforces CLOUD_LIMITS separately at the publish boundary.
export const LOCAL_ASSET_IMPORT_LIMITS = Object.freeze({
  maxSingleFileBytes: Number.MAX_SAFE_INTEGER,
  maxTotalBytes: Number.MAX_SAFE_INTEGER,
  maxFiles: CLOUD_LIMITS.maxFilesPerRelease,
  maxPathLength: CLOUD_LIMITS.maxPathLength,
  maxPathDepth: CLOUD_LIMITS.maxPathDepth,
} as const);

export interface PlannedConsumerFileRewrite {
  readonly relPath: string;
  readonly finalRelPath: string;
  readonly originalContent: string;
  readonly updatedContent: string;
  readonly identity: SourceFileIdentity;
  readonly isImportedGltf?: boolean;
}

export interface AppliedAssetImportTransaction {
  readonly backupDir: string;
  readonly backupRelDir: string;
  readonly plan: AssetImportPlan;
  readonly rewrites: readonly PlannedConsumerFileRewrite[];
  verifyInstalled(): Promise<void>;
  rollbackOwnedChanges(signal?: AbortSignal): Promise<void>;
  cleanupBackup(): Promise<void>;
}

export function isWebAssetImportEngine(engineId: string): boolean {
  return WEB_ASSET_IMPORT_ENGINES.has(engineId);
}

export function computeDeterministicImportedAssetPath(
  nfcRelPath: string,
  byteSha256: string,
  verifiedExtNoDot: string,
): string {
  const normalizedNfc = nfcRelPath.normalize("NFC");
  const cleanExt = verifiedExtNoDot.replace(/^\./, "").toLowerCase();
  const digest = sha256Hex(canonicalJson([normalizedNfc, byteSha256.toLowerCase()]));
  const target = `assets/imported/u-${digest}.${cleanExt}`;
  const check = validateSafeRelativeArtifactPath(target);
  if (!check.ok) {
    throw new AssetImportPathError("PATH_UNSAFE", `Generated target path failed safety validation: ${check.error.message}`);
  }
  assertTrackedSourcePath(target);
  return target;
}

export function isAlreadySafeAsciiAssetPath(relPath: string): boolean {
  if (!relPath || !SAFE_ASCII_PRINTABLE_RE.test(relPath)) return false;
  if (!relPath.startsWith("assets/") || isOfflineArtSourcePath(relPath)) return false;
  try {
    assertTrackedSourcePath(relPath);
  } catch {
    return false;
  }
  const artifactCheck = validateSafeRelativeArtifactPath(relPath);
  if (!artifactCheck.ok) return false;
  if (RESERVED_GENERATED_ASSET_RE.test(relPath)) return false;
  return true;
}

function getLowercaseExtension(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

function checkSegmentSafety(
  segment: string,
  label: "raw" | "NFC" | "NFKC",
  index: number,
  relPath: string,
): void {
  if (!segment) {
    throw new AssetImportPathError("PATH_UNSAFE", `Empty ${label} path segment in "${relPath}"`, { path: relPath });
  }
  if (segment === "." || segment === "..") {
    throw new AssetImportPathError("PATH_UNSAFE", `Dot segment "${segment}" (${label}) is forbidden in "${relPath}"`, {
      path: relPath,
    });
  }
  if (segment.startsWith(".")) {
    throw new AssetImportPathError(
      "SECRET_FILE_BLOCKED",
      `Hidden dotfile or directory segment "${segment}" (${label}) is forbidden in "${relPath}"`,
      { path: relPath },
    );
  }
  if (segment.startsWith(" ") || segment.endsWith(" ") || segment.endsWith(".")) {
    throw new AssetImportPathError(
      "PATH_UNSAFE",
      `Leading/trailing space or trailing dot forbidden in ${label} segment "${segment}" of "${relPath}"`,
      { path: relPath },
    );
  }
  if (
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("%") ||
    segment.includes("?") ||
    segment.includes("#") ||
    segment.includes(":") ||
    CONTROL_OR_BIDI_RE.test(segment) ||
    LONE_SURROGATE_RE.test(segment) ||
    VARIANT_SEPARATOR_RE.test(segment)
  ) {
    throw new AssetImportPathError(
      "PATH_UNSAFE",
      `Forbidden character in ${label} path segment "${segment}" of "${relPath}"`,
      { path: relPath },
    );
  }
  if (!ALLOWED_UNICODE_SEGMENT_RE.test(segment)) {
    throw new AssetImportPathError(
      "PATH_UNSAFE",
      `Unsupported character in ${label} path segment "${segment}" of "${relPath}"`,
      { path: relPath },
    );
  }
  if (WINDOWS_RESERVED_DEVICE_RE.test(segment)) {
    throw new AssetImportPathError(
      "PATH_UNSAFE",
      `Windows reserved device name forbidden in ${label} segment "${segment}" of "${relPath}"`,
      { path: relPath },
    );
  }
  if (isIgnoredSourceEntry(segment, index)) {
    throw new AssetImportPathError(
      "PATH_UNSAFE",
      `Ignored or restricted workspace segment "${segment}" (${label}) is forbidden in "${relPath}"`,
      { path: relPath },
    );
  }
}

export interface ValidatedRawImportPath {
  readonly rawRelPath: string;
  readonly nfcRelPath: string;
  readonly nfkcRelPath: string;
  readonly nfkcLowerPath: string;
  readonly displayName: string;
  readonly declaredExt: string;
  readonly segments: readonly string[];
}

/**
 * Validates the original relative path and EVERY parent segment BEFORE mapping to an ASCII target.
 * Uses NFC for canonical identity and checks NFKC + case-folding for collisions, reserved names,
 * hidden/secret paths, traversal, variant separators, bidi/control chars, and length/depth limits.
 */
export function validateRawAssetImportPath(
  rawRelPath: string,
  limits: Pick<AssetImportPlanLimits, "maxPathLength" | "maxPathDepth"> = {},
): ValidatedRawImportPath {
  const maxPathLength = limits.maxPathLength ?? CLOUD_LIMITS.maxPathLength;
  const maxPathDepth = limits.maxPathDepth ?? CLOUD_LIMITS.maxPathDepth;

  if (typeof rawRelPath !== "string" || rawRelPath.length === 0) {
    throw new AssetImportPathError("PATH_UNSAFE", "Asset path must be a non-empty string");
  }
  if (LONE_SURROGATE_RE.test(rawRelPath)) {
    throw new AssetImportPathError("PATH_UNSAFE", "Asset path contains lone UTF-16 surrogates");
  }
  if (CONTROL_OR_BIDI_RE.test(rawRelPath)) {
    throw new AssetImportPathError("PATH_UNSAFE", `Control or bidirectional formatting character forbidden in path: ${JSON.stringify(rawRelPath)}`);
  }
  if (rawRelPath.includes("\\") || VARIANT_SEPARATOR_RE.test(rawRelPath)) {
    throw new AssetImportPathError("PATH_UNSAFE", `Backslash or variant separator forbidden in path: ${rawRelPath}`);
  }
  if (rawRelPath.startsWith("/") || rawRelPath.endsWith("/")) {
    throw new AssetImportPathError("PATH_UNSAFE", `Asset path must be relative without leading/trailing slash: ${rawRelPath}`);
  }
  if (rawRelPath.includes("//")) {
    throw new AssetImportPathError("PATH_UNSAFE", `Empty segment forbidden in path: ${rawRelPath}`);
  }
  if (WINDOWS_DRIVE_PREFIX_RE.test(rawRelPath) || URL_SCHEME_PREFIX_RE.test(rawRelPath)) {
    throw new AssetImportPathError("PATH_UNSAFE", `Absolute drive or URL scheme forbidden in path: ${rawRelPath}`);
  }
  if (rawRelPath.includes("%") || rawRelPath.includes("?") || rawRelPath.includes("#")) {
    throw new AssetImportPathError("PATH_UNSAFE", `Percent-encoding, query, or fragment characters are forbidden in filename: ${rawRelPath}`);
  }

  const nfcRelPath = rawRelPath.normalize("NFC");
  const nfkcRelPath = rawRelPath.normalize("NFKC");
  for (const [label, form] of [["raw", rawRelPath], ["NFC", nfcRelPath], ["NFKC", nfkcRelPath]] as const) {
    if (form.length > maxPathLength) {
      throw new AssetImportPathError(
        "LIMIT_EXCEEDED",
        `Asset path (${label}) exceeds maximum length (${maxPathLength}): ${form.slice(0, 64)}`,
        { path: rawRelPath, maxPathLength },
      );
    }
    if (
      form.includes("\\") ||
      VARIANT_SEPARATOR_RE.test(form) ||
      form.startsWith("/") ||
      form.endsWith("/") ||
      form.includes("//") ||
      WINDOWS_DRIVE_PREFIX_RE.test(form) ||
      URL_SCHEME_PREFIX_RE.test(form) ||
      form.includes("%") ||
      form.includes("?") ||
      form.includes("#") ||
      CONTROL_OR_BIDI_RE.test(form)
    ) {
      throw new AssetImportPathError("PATH_UNSAFE", `Asset path (${label}) contains forbidden syntax: ${rawRelPath}`);
    }
  }

  const rawSegments = rawRelPath.split("/");
  const nfcSegments = nfcRelPath.split("/");
  const nfkcSegments = nfkcRelPath.split("/");
  if (
    rawSegments.length !== nfcSegments.length ||
    rawSegments.length !== nfkcSegments.length
  ) {
    throw new AssetImportPathError("PATH_UNSAFE", `Unicode normalization changed path separator structure: ${rawRelPath}`);
  }
  if (rawSegments.length > maxPathDepth) {
    throw new AssetImportPathError(
      "LIMIT_EXCEEDED",
      `Asset path depth (${rawSegments.length}) exceeds maximum (${maxPathDepth}): ${rawRelPath}`,
      { path: rawRelPath, depth: rawSegments.length, maxPathDepth },
    );
  }

  for (let i = 0; i < rawSegments.length; i++) {
    const rawSeg = rawSegments[i]!;
    const nfcSeg = nfcSegments[i]!;
    const nfkcSeg = nfkcSegments[i]!;
    checkSegmentSafety(rawSeg, "raw", i, rawRelPath);
    checkSegmentSafety(nfcSeg, "NFC", i, rawRelPath);
    checkSegmentSafety(nfkcSeg, "NFKC", i, rawRelPath);
    if (i < rawSegments.length - 1 && (isOfflineArtSourceEntry(rawSeg) || isOfflineArtSourceEntry(nfkcSeg))) {
      throw new AssetImportPathError("PATH_UNSAFE", `Offline art-source path is outside runtime import scope: ${rawRelPath}`);
    }
  }

  const nfkcLowerPath = collisionKey(nfkcRelPath);
  if (
    nfkcLowerPath === "api/v1" ||
    nfkcLowerPath.startsWith("api/v1/") ||
    nfcRelPath.toLowerCase() === "api/v1" ||
    nfcRelPath.toLowerCase().startsWith("api/v1/")
  ) {
    throw new AssetImportPathError("PATH_UNSAFE", `Reserved API namespace forbidden in path: ${rawRelPath}`);
  }
  if (
    nfkcLowerPath === "index.html" ||
    RESERVED_GENERATED_ASSET_RE.test(rawRelPath) ||
    RESERVED_GENERATED_ASSET_RE.test(nfcRelPath) ||
    RESERVED_GENERATED_ASSET_RE.test(nfkcRelPath)
  ) {
    throw new AssetImportPathError("PATH_COLLISION", `Asset path conflicts with reserved generated output filename: ${rawRelPath}`);
  }

  if (!rawRelPath.startsWith("assets/") && !rawRelPath.startsWith("public/")) {
    throw new AssetImportPathError("PATH_UNSAFE", `Import path must be under assets/ or public/: ${rawRelPath}`);
  }
  // Only the literal directory assets/env/ has the contract exception.
  if (nfkcRelPath.startsWith("assets/env/") && !rawRelPath.startsWith("assets/env/")) {
    throw new AssetImportPathError("SECRET_FILE_BLOCKED", `Invalid environment directory alias: ${rawRelPath}`);
  }
  // Run secret file path check BEFORE any hashing/mapping (preserving exact `assets/env/` exception).
  for (const candidate of [rawRelPath, nfcRelPath, nfkcRelPath]) {
    const secretCheck = detectBlockedSecretFilePath(candidate, "file");
    if (secretCheck.blocked) {
      throw new AssetImportPathError("SECRET_FILE_BLOCKED", secretCheck.reason, { path: rawRelPath });
    }
  }

  const declaredExt = getLowercaseExtension(nfkcRelPath);
  if (declaredExt !== getLowercaseExtension(rawRelPath) ||
      (!IMPORTABLE_MEDIA_EXTENSIONS.has(declaredExt) && declaredExt !== ".bin")) {
    throw new AssetImportPathError("EXTENSION_NOT_ALLOWED", `Unsupported asset extension: ${rawRelPath}`);
  }

  return {
    rawRelPath,
    nfcRelPath,
    nfkcRelPath,
    nfkcLowerPath,
    displayName: nfcSegments[nfcSegments.length - 1]!,
    declaredExt,
    segments: nfcSegments,
  };
}

function hasWavRiffChunks(bytes: Buffer): boolean {
  if (
    bytes.length < 44 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WAVE"
  ) {
    return false;
  }
  const end = bytes.readUInt32LE(4) + 8;
  if (end > bytes.length) return false;
  let hasFmt = false;
  let hasData = false;
  let offset = 12;
  while (offset + 8 <= end) {
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
    if (offset > end) return false;
    if (type === "fmt " && size >= 16) hasFmt = true;
    if (type === "data" && size > 0) hasData = true;
  }
  return offset === end && hasFmt && hasData;
}

function isAvifBytes(bytes: Buffer): boolean {
  if (bytes.byteLength < 16 || bytes.toString("latin1", 4, 8) !== "ftyp") return false;
  const boxSize = bytes.readUInt32BE(0);
  if (boxSize < 16 || boxSize > bytes.byteLength || !bytes.includes("av01", boxSize) ||
      (!bytes.includes("mdat", boxSize) && !bytes.includes("idat", boxSize))) return false;
  const major = bytes.toString("latin1", 8, 12);
  if (major === "avif" || major === "avis") return true;
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    const brand = bytes.toString("latin1", offset, offset + 4);
    if (brand === "avif" || brand === "avis") return true;
  }
  return false;
}

function isWebmBytes(bytes: Buffer): boolean {
  if (bytes.byteLength < 20 || !bytes.subarray(0, 4).equals(EBML_MAGIC)) return false;
  const headerSlice = bytes.subarray(0, Math.min(bytes.byteLength, 128)).toString("latin1").toLowerCase();
  return headerSlice.includes("webm") &&
    bytes.includes(Buffer.from([0x18, 0x53, 0x80, 0x67])) && // Segment
    bytes.includes(Buffer.from([0x16, 0x54, 0xae, 0x6b])) && // Tracks
    bytes.includes(Buffer.from([0x1f, 0x43, 0xb6, 0x75])); // Cluster
}

function isKtx2Texture(bytes: Buffer): boolean {
  if (bytes.length < 104 || !bytes.subarray(0, 12).equals(KTX2_MAGIC) ||
      !bytes.readUInt32LE(20) || ![1, 6].includes(bytes.readUInt32LE(36))) return false;
  // A zero levelCount still requires one level index entry.
  const levels = Math.max(1, bytes.readUInt32LE(40));
  const endOfIndex = 80 + levels * 24;
  if (levels > 32 || endOfIndex > bytes.length) return false;
  for (let pos = 80; pos < endOfIndex; pos += 24) {
    const offset = bytes.readBigUInt64LE(pos);
    const length = bytes.readBigUInt64LE(pos + 8);
    if (!length || offset < endOfIndex || offset + length > bytes.length) return false;
  }
  return true;
}

/**
 * Verifies real binary magic bytes / container structure and enforces strict agreement
 * between the declared extension and the probed media format (rejecting disguised binaries).
 */
export async function verifyImportedMediaBytes(params: {
  readonly rawRelPath: string;
  readonly declaredExt: string;
  readonly bytes: Buffer;
  readonly maxSingleFileBytes?: number;
  readonly allowedGltfBinByteLength?: number;
  readonly signal?: AbortSignal;
}): Promise<VerifiedMediaInfo> {
  const { rawRelPath, declaredExt, bytes, signal } = params;
  const maxBytes = params.maxSingleFileBytes ?? LOCAL_ASSET_IMPORT_LIMITS.maxSingleFileBytes;
  if (bytes.byteLength <= 0) {
    throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `Asset file is empty: ${rawRelPath}`, { path: rawRelPath });
  }
  if (bytes.byteLength > maxBytes) {
    throw new AssetImportPathError(
      "LIMIT_EXCEEDED",
      `Asset "${rawRelPath}" (${bytes.byteLength} bytes) exceeds maximum file size (${maxBytes} bytes)`,
      { path: rawRelPath, bytes: bytes.byteLength, maxSingleFileBytes: maxBytes },
    );
  }

  const ext = declaredExt.toLowerCase();
  if (ext === ".bin") {
    if (params.allowedGltfBinByteLength !== undefined && params.allowedGltfBinByteLength === bytes.byteLength) {
      // glTF buffers have no magic of their own. Reject recognized foreign containers
      // and credential material even when a document claims their exact length.
      const head = bytes.toString("latin1", 0, 32);
      if (/^(?:SQLite format 3\x00|MZ|\x7fELF|PK\x03\x04|\x89PNG|\xff\xd8\xff|glTF|RIFF|OggS|ID3|fLaC)/.test(head) ||
          probeAudioAsset(bytes)) {
        throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `Unexpected file format in glTF buffer: ${rawRelPath}`);
      }
      if (scanTextForSecrets(bytes.toString("utf8"), rawRelPath).length) {
        throw new AssetImportPathError("SECRET_FILE_BLOCKED", `Sensitive data in glTF buffer: ${rawRelPath}`);
      }
      return { verifiedExt: "bin", mediaType: "application/octet-stream", declaredExt: ext };
    }
    throw new AssetImportPathError(
      "EXTENSION_NOT_ALLOWED",
      `Standalone binary file "${rawRelPath}" cannot be imported without a verified glTF buffer reference`,
      { path: rawRelPath, extension: ext },
    );
  }

  if (!IMPORTABLE_MEDIA_EXTENSIONS.has(ext)) {
    throw new AssetImportPathError(
      "EXTENSION_NOT_ALLOWED",
      `File extension "${ext}" is not an allowed runtime media format: ${rawRelPath}`,
      { path: rawRelPath, extension: ext },
    );
  }

  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp") {
    let probed;
    try {
      probed = probeImageBytes(bytes, { maxBytes });
    } catch (err) {
      throw new AssetImportPathError(
        "MEDIA_FORMAT_MISMATCH",
        `File "${rawRelPath}" failed raster image verification: ${err instanceof Error ? err.message : String(err)}`,
        { path: rawRelPath, extension: ext },
      );
    }
    const expectedMediaType =
      ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
    if (probed.mediaType !== expectedMediaType) {
      throw new AssetImportPathError(
        "MEDIA_FORMAT_MISMATCH",
        `File "${rawRelPath}" is disguised: declared "${ext}" but real bytes are "${probed.mediaType}"`,
        { path: rawRelPath, extension: ext, detectedMediaType: probed.mediaType },
      );
    }
    return {
      verifiedExt: probed.extension.slice(1),
      mediaType: probed.mediaType,
      declaredExt: ext,
    };
  }

  if (ext === ".avif") {
    if (!isAvifBytes(bytes)) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `File "${rawRelPath}" is not a valid AVIF image`, {
        path: rawRelPath,
      });
    }
    return { verifiedExt: "avif", mediaType: "image/avif", declaredExt: ext };
  }

  if (ext === ".ktx2") {
    if (!isKtx2Texture(bytes)) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `File "${rawRelPath}" is not a valid KTX2 texture`, {
        path: rawRelPath,
      });
    }
    return { verifiedExt: "ktx2", mediaType: "image/ktx2", declaredExt: ext };
  }

  if (ext === ".svg") {
    if (bytes.includes(0)) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `SVG file "${rawRelPath}" contains binary NUL bytes`, {
        path: rawRelPath,
      });
    }
    let text: string;
    try {
      text = decodeUtf8(bytes);
    } catch {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `SVG file "${rawRelPath}" is not valid UTF-8`, {
        path: rawRelPath,
      });
    }
    const svg = text.trim().replace(/^<\?xml\s[^?]*\?>\s*/i, "").replace(/^(?:<!--[\s\S]*?-->\s*)+/, "");
    if (!/^<svg(?:[\s/>])/i.test(svg) || !/(?:<\/svg\s*>|\/>)$/i.test(svg)) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `File "${rawRelPath}" does not contain a valid <svg> root`, {
        path: rawRelPath,
      });
    }
    const secretFindings = scanTextForSecrets(text, rawRelPath);
    if (secretFindings.length > 0) {
      throw new AssetImportPathError(
        "SECRET_FILE_BLOCKED",
        `SVG asset "${rawRelPath}" contains sensitive credential material (${secretFindings[0]!.ruleId})`,
        { path: rawRelPath },
      );
    }
    return { verifiedExt: "svg", mediaType: "image/svg+xml", declaredExt: ext };
  }

  if (ext === ".wav" || ext === ".mp3" || ext === ".ogg" || ext === ".flac" || ext === ".m4a") {
    const probed = probeAudioAsset(bytes);
    if (!probed) {
      throw new AssetImportPathError(
        "MEDIA_FORMAT_MISMATCH",
        `File "${rawRelPath}" failed real audio container verification`,
        { path: rawRelPath, extension: ext },
      );
    }
    const detectedExt = AUDIO_ASSET_EXTENSIONS[probed.mediaType];
    if (detectedExt !== ext || (ext === ".wav" && !hasWavRiffChunks(bytes))) {
      throw new AssetImportPathError(
        "MEDIA_FORMAT_MISMATCH",
        `Audio file "${rawRelPath}" is disguised: declared "${ext}" but real format is "${probed.mediaType}" (${detectedExt})`,
        { path: rawRelPath, extension: ext, detectedMediaType: probed.mediaType },
      );
    }
    return {
      verifiedExt: detectedExt.slice(1),
      mediaType: probed.mediaType,
      declaredExt: ext,
    };
  }

  if (ext === ".webm") {
    if (!isWebmBytes(bytes)) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `File "${rawRelPath}" is not a valid WebM container`, {
        path: rawRelPath,
      });
    }
    return { verifiedExt: "webm", mediaType: "audio/webm", declaredExt: ext };
  }

  if (ext === ".glb") {
    try {
      readGlbDocument(bytes, maxBytes);
    } catch (err) {
      throw new AssetImportPathError(
        "MEDIA_FORMAT_MISMATCH",
        `File "${rawRelPath}" is not a valid GLB v2 model: ${err instanceof Error ? err.message : String(err)}`,
        { path: rawRelPath },
      );
    }
    const inspection = await inspectGlbBufferAsync(bytes, { maxFileBytes: maxBytes, ...(signal ? { signal } : {}) });
    if (!inspection.valid) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `File "${rawRelPath}" failed GLB inspection`, {
        path: rawRelPath,
      });
    }
    if (!inspection.selfContained || inspection.externalUris.length > 0) {
      throw new AssetImportPathError(
        "EXTERNAL_GLB_DEPENDENCY",
        `GLB "${rawRelPath}" references external URI dependencies (${inspection.externalUris.join(", ")}); re-export as a self-contained GLB or bind dependencies explicitly`,
        { path: rawRelPath, externalUris: inspection.externalUris },
      );
    }
    return { verifiedExt: "glb", mediaType: "model/gltf-binary", declaredExt: ext };
  }

  if (ext === ".gltf") {
    if (bytes.includes(0)) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `glTF file "${rawRelPath}" contains binary NUL bytes`, {
        path: rawRelPath,
      });
    }
    let parsed: unknown;
    let text: string;
    try {
      text = decodeUtf8(bytes);
      parsed = JSON.parse(text);
    } catch {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `glTF file "${rawRelPath}" is not valid UTF-8 JSON`, {
        path: rawRelPath,
      });
    }
    const assetObj =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { asset?: unknown }).asset
        : null;
    const version =
      assetObj && typeof assetObj === "object" && !Array.isArray(assetObj)
        ? (assetObj as { version?: unknown }).version
        : null;
    if (version !== "2.0") {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `glTF file "${rawRelPath}" is missing valid asset.version`, {
        path: rawRelPath,
      });
    }
    const secretFindings = scanTextForSecrets(text, rawRelPath);
    if (secretFindings.length > 0) {
      throw new AssetImportPathError(
        "SECRET_FILE_BLOCKED",
        `glTF asset "${rawRelPath}" contains sensitive credential material (${secretFindings[0]!.ruleId})`,
        { path: rawRelPath },
      );
    }
    return { verifiedExt: "gltf", mediaType: "model/gltf+json", declaredExt: ext };
  }

  if (ext === ".hdr" || ext === ".exr") {
    try {
      probeAmbientCgTextureBytes(rawRelPath, bytes, Number.MAX_SAFE_INTEGER);
      if (ext === ".hdr" && !/FORMAT=32-bit_rle_(?:rgbe|xyze)/i.test(bytes.toString("latin1", 0, 4096))) {
        throw new Error("Missing HDR format");
      }
    } catch {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `Invalid environment texture: ${rawRelPath}`);
    }
    return { verifiedExt: ext.slice(1), mediaType: "application/octet-stream", declaredExt: ext };
  }

  if (ext === ".woff2") {
    if (bytes.byteLength <= 48 || !bytes.subarray(0, 4).equals(WOFF2_MAGIC) ||
        bytes.readUInt32BE(8) !== bytes.length || !bytes.readUInt16BE(12) ||
        !bytes.readUInt32BE(20) || bytes.readUInt32BE(20) > bytes.length - 48) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `File "${rawRelPath}" is not a valid WOFF2 font`, {
        path: rawRelPath,
      });
    }
    return { verifiedExt: "woff2", mediaType: "font/woff2", declaredExt: ext };
  }

  throw new AssetImportPathError("EXTENSION_NOT_ALLOWED", `Unsupported media extension "${ext}": ${rawRelPath}`);
}

/**
 * Verifies an external local file selected via native picker does not disguise a mismatched
 * format behind a misleading extension (e.g. `.mp3` renamed `.wav`, or secret file extensions).
 */
export async function assertExternalSourceMatchesExpectedMedia(params: {
  readonly sourceFilePath: string;
  readonly bytes: Buffer;
  readonly expectedKind: "image" | "audio" | "model3d";
  readonly maxSingleFileBytes?: number;
  readonly signal?: AbortSignal;
}): Promise<VerifiedMediaInfo> {
  const declaredExt = validateExternalSourceName(params.sourceFilePath, params.expectedKind);
  return verifyImportedMediaBytes({
    rawRelPath: path.basename(params.sourceFilePath),
    declaredExt,
    bytes: params.bytes,
    ...(params.maxSingleFileBytes !== undefined ? { maxSingleFileBytes: params.maxSingleFileBytes } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

// The picker authorizes an absolute path. Only its leaf is a media declaration.
export function validateExternalSourceName(sourceFilePath: string, expectedKind: "image" | "audio" | "model3d"): string {
  const baseName = path.basename(sourceFilePath);
  const secretCheck = detectBlockedSecretFilePath(baseName.normalize("NFKC"), "file");
  if (secretCheck.blocked) {
    throw new AssetImportPathError("SECRET_FILE_BLOCKED", secretCheck.reason, { sourceFilePath: baseName });
  }
  const declaredExt = getLowercaseExtension(baseName);
  if (!declaredExt) {
    throw new AssetImportPathError(
      "EXTENSION_NOT_ALLOWED",
      `Local asset file "${baseName}" must include a valid media file extension`,
    );
  }
  if (!IMPORTABLE_MEDIA_EXTENSIONS.has(declaredExt)) {
    throw new AssetImportPathError(
      "EXTENSION_NOT_ALLOWED",
      `Local asset file "${baseName}" has unsupported extension "${declaredExt}"`,
    );
  }
  const expectedExts =
    expectedKind === "image"
      ? new Set([".png", ".jpg", ".jpeg", ".webp"])
      : expectedKind === "audio"
        ? new Set([".wav", ".mp3", ".ogg", ".flac", ".m4a"])
        : new Set([".glb"]);
  if (!expectedExts.has(declaredExt)) {
    throw new AssetImportPathError(
      "MEDIA_FORMAT_MISMATCH",
      `Local ${expectedKind} asset "${baseName}" has incompatible extension "${declaredExt}"`,
    );
  }
  return declaredExt;
}

function assertNoFileDirectoryPrefixCollisions(
  allPaths: Iterable<{ readonly nfkcLower: string; readonly display: string }>,
): void {
  const fileSet = new Map<string, string>();
  const dirSet = new Map<string, string>();
  for (const item of allPaths) {
    const existingDir = dirSet.get(item.nfkcLower);
    if (existingDir) {
      throw new AssetImportPathError(
        "PATH_COLLISION",
        `File/directory collision between "${item.display}" and "${existingDir}"`,
      );
    }
    const segs = item.nfkcLower.split("/");
    const spelling = item.display.split("/");
    let prefix = "";
    for (let i = 0; i < segs.length - 1; i++) {
      prefix = prefix ? `${prefix}/${segs[i]!}` : segs[i]!;
      const existingFile = fileSet.get(prefix);
      if (existingFile) {
        throw new AssetImportPathError(
          "PATH_COLLISION",
          `File/directory collision between file "${existingFile}" and ancestor of "${item.display}"`,
        );
      }
      const originalPrefix = spelling.slice(0, i + 1).join("/");
      const prior = dirSet.get(prefix);
      if (prior && prior !== originalPrefix) {
        throw new AssetImportPathError("PATH_COLLISION", `Directory aliases: "${prior}" and "${originalPrefix}"`);
      }
      dirSet.set(prefix, originalPrefix);
    }
    if (!fileSet.has(item.nfkcLower)) fileSet.set(item.nfkcLower, item.display);
  }
}

/**
 * Pure deterministic planner for non-ASCII / space user media asset imports.
 * - Validates every original path and parent segment BEFORE mapping
 * - Enforces NFC identity, NFKC + case-folding collision checks, secret blocking,
 *   extension allowlist, and real binary media format verification
 * - Produces deterministic sorted target paths:
 *   `assets/imported/u-<SHA256(canonicalJson([nfcRelPath, byteSha256]))>.<verifiedExt>`
 * - Forbids overwrites, NFC/NFKC/case aliases, file/dir collisions, and target collisions.
 */
export async function planAssetImport(
  candidates: readonly AssetImportCandidateInput[],
  options: {
    readonly existingWorkspacePaths?: readonly string[];
    readonly existingWorkspaceBytes?: number;
    readonly allowedGltfBinByteLengths?: ReadonlyMap<string, number>;
    readonly limits?: AssetImportPlanLimits;
    readonly signal?: AbortSignal;
  } = {},
): Promise<AssetImportPlan> {
  const maxSingleFileBytes = options.limits?.maxSingleFileBytes ?? LOCAL_ASSET_IMPORT_LIMITS.maxSingleFileBytes;
  const maxTotalBytes = options.limits?.maxTotalBytes ?? LOCAL_ASSET_IMPORT_LIMITS.maxTotalBytes;
  const maxFiles = options.limits?.maxFiles ?? LOCAL_ASSET_IMPORT_LIMITS.maxFiles;
  const maxPathLength = options.limits?.maxPathLength ?? LOCAL_ASSET_IMPORT_LIMITS.maxPathLength;
  const maxPathDepth = options.limits?.maxPathDepth ?? LOCAL_ASSET_IMPORT_LIMITS.maxPathDepth;

  const existingPaths = options.existingWorkspacePaths ?? [];
  const existingNfcSet = new Map<string, string>();
  const existingNfkcLowerSet = new Map<string, string>();
  for (const existing of existingPaths) {
    const nfc = existing.normalize("NFC");
    const nfkcLower = collisionKey(existing);
    const prevNfc = existingNfcSet.get(nfc);
    if (prevNfc && prevNfc !== existing) {
      throw new AssetImportPathError(
        "PATH_COLLISION",
        `NFC/NFD path collision in workspace: "${prevNfc}" vs "${existing}"`,
      );
    }
    const prevNfkc = existingNfkcLowerSet.get(nfkcLower);
    if (prevNfkc && prevNfkc !== existing) {
      throw new AssetImportPathError(
        "PATH_COLLISION",
        `Case/NFKC path collision in workspace: "${prevNfkc}" vs "${existing}"`,
      );
    }
    existingNfcSet.set(nfc, existing);
    existingNfkcLowerSet.set(nfkcLower, existing);
  }

  const candidateRawSet = new Set<string>();
  const candidateNfcSet = new Map<string, string>();
  const candidateNfkcLowerSet = new Map<string, string>();

  const validatedInputs: Array<{
    readonly input: AssetImportCandidateInput;
    readonly validated: ValidatedRawImportPath;
  }> = [];

  for (const input of candidates) {
    options.signal?.throwIfAborted();
    const validated = validateRawAssetImportPath(input.rawRelPath, { maxPathLength, maxPathDepth });
    if (input.sourceScope && !input.rawRelPath.startsWith(input.sourceScope === "public" ? "public/" : "assets/")) {
      throw new AssetImportPathError("PATH_UNSAFE", "Asset import scope does not match its source directory");
    }
    const prevCandidateNfc = candidateNfcSet.get(validated.nfcRelPath);
    if (prevCandidateNfc !== undefined) {
      throw new AssetImportPathError(
        "PATH_COLLISION",
        `Duplicate or NFC/NFD-colliding asset path: "${prevCandidateNfc}" vs "${input.rawRelPath}"`,
      );
    }
    const prevCandidateNfkc = candidateNfkcLowerSet.get(validated.nfkcLowerPath);
    if (prevCandidateNfkc !== undefined) {
      throw new AssetImportPathError(
        "PATH_COLLISION",
        `Case/NFKC-colliding asset path: "${prevCandidateNfkc}" vs "${input.rawRelPath}"`,
      );
    }
    candidateNfcSet.set(validated.nfcRelPath, input.rawRelPath);
    candidateNfkcLowerSet.set(validated.nfkcLowerPath, input.rawRelPath);

    // Check against untouched existing workspace paths (excluding the candidate's own raw path).
    const existingNfc = existingNfcSet.get(validated.nfcRelPath);
    if (existingNfc !== undefined && existingNfc !== input.rawRelPath && !candidateRawSet.has(existingNfc)) {
      throw new AssetImportPathError(
        "PATH_COLLISION",
        `NFC/NFD collision with existing workspace file "${existingNfc}" for "${input.rawRelPath}"`,
      );
    }
    const existingNfkc = existingNfkcLowerSet.get(validated.nfkcLowerPath);
    if (existingNfkc !== undefined && existingNfkc !== input.rawRelPath && !candidateRawSet.has(existingNfkc)) {
      throw new AssetImportPathError(
        "PATH_COLLISION",
        `Case/NFKC collision with existing workspace file "${existingNfkc}" for "${input.rawRelPath}"`,
      );
    }

    if (!isAlreadySafeAsciiAssetPath(input.rawRelPath)) {
      candidateRawSet.add(input.rawRelPath);
      validatedInputs.push({ input, validated });
    }
  }

  assertNoFileDirectoryPrefixCollisions(
    [...existingNfkcLowerSet, ...candidateNfkcLowerSet].map(([nfkcLower, display]) => ({ nfkcLower, display })),
  );

  // Sort deterministically by canonical NFC relative path.
  validatedInputs.sort((a, b) =>
    a.validated.nfcRelPath < b.validated.nfcRelPath
      ? -1
      : a.validated.nfcRelPath > b.validated.nfcRelPath
        ? 1
        : 0,
  );

  // Enforce total file count & total size limits before producing targets.
  const untouchedExistingPaths = existingPaths.filter((p) => !candidateRawSet.has(p));
  const totalFileCount = untouchedExistingPaths.length + validatedInputs.length;
  if (totalFileCount > maxFiles) {
    throw new AssetImportPathError(
      "LIMIT_EXCEEDED",
      `Workspace file count (${totalFileCount}) exceeds maximum (${maxFiles})`,
      { totalFileCount, maxFiles },
    );
  }

  let totalBytes = options.existingWorkspaceBytes ?? 0;
  const entries: PlannedAssetImportEntry[] = [];
  const byRawRelPath = new Map<string, PlannedAssetImportEntry>();
  const byNfcRelPath = new Map<string, PlannedAssetImportEntry>();
  const byTargetRelPath = new Map<string, PlannedAssetImportEntry>();
  const targetNfkcLowerSet = new Map<string, string>();
  const untouchedNfkcLowerSet = new Map<string, string>();
  for (const untouched of untouchedExistingPaths) {
    untouchedNfkcLowerSet.set(collisionKey(untouched), untouched);
  }

  for (const { input, validated } of validatedInputs) {
    options.signal?.throwIfAborted();
    const allowedBinLen =
      options.allowedGltfBinByteLengths?.get(validated.nfcRelPath) ??
      options.allowedGltfBinByteLengths?.get(input.rawRelPath);
    const verified = await verifyImportedMediaBytes({
      rawRelPath: input.rawRelPath,
      declaredExt: validated.declaredExt,
      bytes: input.bytes,
      maxSingleFileBytes,
      ...(allowedBinLen !== undefined ? { allowedGltfBinByteLength: allowedBinLen } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    totalBytes += input.bytes.byteLength;
    if (totalBytes > maxTotalBytes) {
      throw new AssetImportPathError(
        "LIMIT_EXCEEDED",
        `Total asset bytes (${totalBytes}) exceeds maximum (${maxTotalBytes})`,
        { totalBytes, maxTotalBytes },
      );
    }

    const byteSha256 = sha256Hex(input.bytes);
    if (input.identity && (input.identity.size !== input.bytes.byteLength ||
        (input.identity.sha256Hex !== undefined && input.identity.sha256Hex !== byteSha256))) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `Asset identity mismatch: ${input.rawRelPath}`);
    }
    const targetRelPath = computeDeterministicImportedAssetPath(
      validated.nfcRelPath,
      byteSha256,
      verified.verifiedExt,
    );
    if (targetRelPath.length > maxPathLength || targetRelPath.split("/").length > maxPathDepth) {
      throw new AssetImportPathError("LIMIT_EXCEEDED", `Normalized path exceeds workspace limits: ${targetRelPath}`);
    }
    const targetNfkcLower = collisionKey(targetRelPath);

    const conflictingExisting = untouchedNfkcLowerSet.get(targetNfkcLower);
    if (conflictingExisting !== undefined) {
      throw new AssetImportPathError(
        "OVERWRITE_FORBIDDEN",
        `Planned target "${targetRelPath}" collides with existing file "${conflictingExisting}"`,
        { targetRelPath, existing: conflictingExisting },
      );
    }
    const conflictingTarget = targetNfkcLowerSet.get(targetNfkcLower);
    if (conflictingTarget !== undefined) {
      throw new AssetImportPathError(
        "PATH_COLLISION",
        `Target path collision: both "${conflictingTarget}" and "${input.rawRelPath}" map to "${targetRelPath}"`,
        { targetRelPath },
      );
    }
    targetNfkcLowerSet.set(targetNfkcLower, input.rawRelPath);

    const entry: PlannedAssetImportEntry = {
      rawRelPath: input.rawRelPath,
      nfcRelPath: validated.nfcRelPath,
      nfkcLowerPath: validated.nfkcLowerPath,
      displayName: validated.displayName,
      targetRelPath,
      verifiedExt: verified.verifiedExt,
      mediaType: verified.mediaType,
      byteSha256,
      bytes: input.bytes.byteLength,
      sourceScope:
        input.sourceScope ??
        (validated.nfcRelPath.startsWith("public/") ? "public" : "assets"),
      ...(input.identity ? { identity: { ...input.identity, sha256Hex: byteSha256 } } : {}),
      payload: input.bytes,
    };

    entries.push(entry);
    byRawRelPath.set(entry.rawRelPath, entry);
    byNfcRelPath.set(entry.nfcRelPath, entry);
    byTargetRelPath.set(entry.targetRelPath, entry);
  }

  // Enforce file/directory prefix collision checks across the final post-import tree!
  assertNoFileDirectoryPrefixCollisions([
    ...[...existingNfkcLowerSet].map(([nfkcLower, display]) => ({ nfkcLower, display })),
    ...entries.map((e) => ({ nfkcLower: collisionKey(e.targetRelPath), display: e.targetRelPath })),
  ]);

  return {
    entries,
    byRawRelPath,
    byNfcRelPath,
    byTargetRelPath,
  };
}

/**
 * Verifies in-root containment and zero symlinks across every ancestor segment and the leaf,
 * opens with `O_NOFOLLOW`, checks post-open identity, reads bounded bytes, and hashes them.
 */
export async function readWorkspaceFileWithIdentity(
  canonicalWorkspaceRoot: string,
  relPosixPath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ readonly bytes: Buffer; readonly identity: SourceFileIdentity }> {
  const { bytes, identity } = await readWorkspaceFileBeforeHash(canonicalWorkspaceRoot, relPosixPath, maxBytes, signal);
  return { bytes, identity: { ...identity, sha256Hex: sha256Hex(bytes) } };
}

// Candidate digests are computed only after validating the original name and probing the bytes.
export async function readWorkspaceFileBeforeHash(
  canonicalWorkspaceRoot: string,
  relPosixPath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ readonly bytes: Buffer; readonly identity: Omit<SourceFileIdentity, "sha256Hex"> }> {
  signal?.throwIfAborted();
  assertLocalNonNetworkRoot(canonicalWorkspaceRoot);
  if (
    !relPosixPath ||
    relPosixPath.startsWith("/") ||
    relPosixPath.endsWith("/") ||
    relPosixPath.includes("\\") ||
    relPosixPath.includes("\0")
  ) {
    throw new AssetImportPathError("PATH_UNSAFE", `Invalid workspace relative path: ${relPosixPath}`);
  }
  const segments = relPosixPath.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new AssetImportPathError("PATH_UNSAFE", `Traversal or empty segment in workspace path: ${relPosixPath}`);
  }

  await assertNoSymlinkPath(canonicalWorkspaceRoot, { leaf: "directory" });
  const rootReal = await realpath(canonicalWorkspaceRoot);

  let cur = rootReal;
  for (let i = 0; i < segments.length; i++) {
    signal?.throwIfAborted();
    cur = path.join(cur, segments[i]!);
    const isLeaf = i === segments.length - 1;
    const st = await lstat(cur, { bigint: true });
    if (st.isSymbolicLink()) {
      throw new AssetImportPathError(
        "SYMLINK_FORBIDDEN",
        `Symlink forbidden at segment "${segments[i]}" in "${relPosixPath}"`,
        { path: relPosixPath },
      );
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new AssetImportPathError("PATH_UNSAFE", `Parent segment "${segments[i]}" is not a directory in "${relPosixPath}"`);
    }
    if (isLeaf && !st.isFile()) {
      throw new AssetImportPathError("UNSUPPORTED_FILE_TYPE", `Non-regular file forbidden at "${relPosixPath}"`);
    }
  }

  const parentReal = await realpath(path.dirname(cur));
  const parentRel = path.relative(rootReal, parentReal);
  if (parentRel && isOutsideRoot(parentRel)) {
    throw new AssetImportPathError("PATH_UNSAFE", `Resolved parent escapes workspace root: ${relPosixPath}`);
  }

  const expected = await lstat(cur, { bigint: true });
  if (expected.isSymbolicLink() || !expected.isFile()) {
    throw new AssetImportPathError("SYMLINK_FORBIDDEN", `Expected regular non-symlink file at "${relPosixPath}"`);
  }
  const handle = await open(cur, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    await assertNoSymlinkPath(cur, { leaf: "file" });
    const postOpen = await lstat(cur, { bigint: true });
    if (
      !opened.isFile() ||
      postOpen.isSymbolicLink() ||
      !postOpen.isFile() ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino ||
      opened.dev !== postOpen.dev ||
      opened.ino !== postOpen.ino
    ) {
      throw new WorkspaceEditConflictError(`File changed while opening "${relPosixPath}"`, {
        reason: "changed",
        changedFiles: [relPosixPath],
        changedFileCount: 1,
      });
    }
    if (opened.size > BigInt(maxBytes)) {
      throw new AssetImportPathError(
        "LIMIT_EXCEEDED",
        `File "${relPosixPath}" (${opened.size.toString()} bytes) exceeds read limit (${maxBytes} bytes)`,
        { path: relPosixPath, maxBytes },
      );
    }

    const declaredSize = Number(opened.size);
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      signal?.throwIfAborted();
      const toRead = Math.min(64 * 1024, maxBytes - total + 1);
      const buf = Buffer.allocUnsafe(Math.max(1, toRead));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new AssetImportPathError(
          "LIMIT_EXCEEDED",
          `File "${relPosixPath}" exceeded read limit (${maxBytes} bytes) during streaming read`,
          { path: relPosixPath, maxBytes },
        );
      }
      chunks.push(buf.subarray(0, bytesRead));
    }

    await assertNoSymlinkPath(cur, { leaf: "file" });
    const named = await lstat(cur, { bigint: true });
    const afterRead = await handle.stat({ bigint: true });
    if (
      named.dev !== opened.dev || named.ino !== opened.ino ||
      afterRead.mtimeNs !== opened.mtimeNs || afterRead.ctimeNs !== opened.ctimeNs ||
      afterRead.dev !== opened.dev ||
      afterRead.ino !== opened.ino ||
      afterRead.size !== BigInt(total) ||
      total !== declaredSize
    ) {
      throw new WorkspaceEditConflictError(`File "${relPosixPath}" changed while reading`, {
        reason: "changed",
        changedFiles: [relPosixPath],
        changedFileCount: 1,
      });
    }

    const bytes = Buffer.concat(chunks, total);
    return {
      bytes,
      identity: {
        dev: afterRead.dev,
        ino: afterRead.ino,
        size: total,
        mtimeNs: afterRead.mtimeNs,
        ctimeNs: afterRead.ctimeNs,
      },
    };
  } finally {
    await handle.close();
  }
}

export interface ScannedWorkspaceTree {
  readonly canonicalRoot: string;
  readonly allTrackedFiles: readonly string[];
  readonly unsafeAssetFiles: readonly string[];
  readonly publicFiles: readonly string[];
  readonly safeAssetFiles: readonly string[];
}

/**
 * Strictly scans workspace files WITHOUT `skipInvalidEntries`:
 * - Rejects ANY symlink or special file inside the tracked tree
 * - Rejects path depth / length overflow, hidden dotfiles (except ignored root metadata),
 *   and NFC/NFD or case/NFKC collisions across tracked files
 * - Separates loose non-ASCII/space `assets/` media from `public/` media and safe ASCII files
 */
export async function scanWorkspaceForAssetImport(
  workspaceDir: string,
  options: {
    readonly limits?: Pick<AssetImportPlanLimits, "maxPathLength" | "maxPathDepth" | "maxFiles">;
    readonly signal?: AbortSignal;
  } = {},
): Promise<ScannedWorkspaceTree> {
  const signal = options.signal;
  signal?.throwIfAborted();
  assertLocalNonNetworkRoot(workspaceDir);
  await assertNoSymlinkPath(workspaceDir, { leaf: "directory" });
  const canonicalRoot = await realpath(workspaceDir);

  const allTrackedFiles: string[] = [];
  const unsafeAssetFiles: string[] = [];
  const publicFiles: string[] = [];
  const safeAssetFiles: string[] = [];

  async function walk(dir: string, relPrefix: string, depth: number): Promise<void> {
    signal?.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (isIgnoredSourceEntry(entry.name, depth)) continue;
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new AssetImportPathError("SYMLINK_FORBIDDEN", `Symlink forbidden inside tracked workspace: ${rel}`, {
          path: rel,
        });
      }
      if (st.isDirectory()) {
        await assertNoSymlinkPath(full, { leaf: "directory" });
        await walk(full, rel, depth + 1);
      } else if (st.isFile()) {
        allTrackedFiles.push(rel);
        if (isOfflineArtSourcePath(rel) || isOfflineBlendMaster(rel)) continue;
        if (rel.startsWith("assets/")) {
          if (isAlreadySafeAsciiAssetPath(rel)) {
            safeAssetFiles.push(rel);
          } else {
            validateRawAssetImportPath(rel, options.limits);
            unsafeAssetFiles.push(rel);
          }
        } else if (rel.startsWith("public/")) {
          publicFiles.push(rel);
        }
      } else {
        throw new AssetImportPathError("UNSUPPORTED_FILE_TYPE", `Special non-regular file forbidden in workspace: ${rel}`, {
          path: rel,
        });
      }
    }
  }

  await walk(canonicalRoot, "", 0);
  return {
    canonicalRoot,
    allTrackedFiles,
    unsafeAssetFiles,
    publicFiles,
    safeAssetFiles,
  };
}

async function verifyDiskIdentityMatches(
  canonicalRoot: string,
  relPath: string,
  expected: SourceFileIdentity,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const live = await readWorkspaceFileWithIdentity(canonicalRoot, relPath, maxBytes, signal);
    return (
      live.identity.dev === expected.dev &&
      live.identity.ino === expected.ino &&
      live.identity.size === expected.size &&
      live.identity.mtimeNs === expected.mtimeNs &&
      live.identity.sha256Hex === expected.sha256Hex
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function pathExistsOnDisk(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function removeEmptyDirsUpTo(
  canonicalRoot: string,
  relFilePath: string,
  keepTopLevelAssets: boolean,
): Promise<void> {
  const segs = relFilePath.split("/").slice(0, -1);
  while (segs.length > 0) {
    if (keepTopLevelAssets && segs.length === 1 && segs[0] === "assets") break;
    const dirAbs = path.join(canonicalRoot, ...segs);
    try {
      await assertNoSymlinkPath(dirAbs, { leaf: "directory" });
      const entries = await readdir(dirAbs);
      if (entries.length > 0) break;
      await rmdir(dirAbs);
    } catch {
      break;
    }
    segs.pop();
  }
}

export type AssetImportApplyStep =
  | { readonly phase: "before_install_targets" }
  | { readonly phase: "after_install_targets" }
  | { readonly phase: "before_write_consumer"; readonly relPath: string }
  | { readonly phase: "before_unlink_source"; readonly relPath: string }
  | { readonly phase: "after_install_complete" };

/**
 * Atomically installs a validated `AssetImportPlan` and its rewritten consumer files
 * under caller-held exclusive workspace lock + CAS protection:
 * 1. Saves a restorable backup of every touched file under `.pressmake/asset-import-<uuid>/backup`
 * 2. Re-verifies every source asset and consumer file identity before mutating disk
 * 3. Installs new ASCII targets exclusively (no overwrite), atomically rewrites consumer files,
 *    and removes original moved source files ONLY after re-verifying identity
 * 4. Rolls back strictly owned changes on any error while preserving concurrent external edits
 *    and reporting `WorkspaceEditConflictError`.
 */
export async function applyWorkspaceAssetImportTransaction(params: {
  readonly canonicalWorkspaceDir: string;
  readonly plan: AssetImportPlan;
  readonly rewrites: readonly PlannedConsumerFileRewrite[];
  readonly maxSingleFileBytes?: number;
  readonly signal?: AbortSignal;
  readonly onStep?: (step: AssetImportApplyStep) => Promise<void> | void;
}): Promise<AppliedAssetImportTransaction> {
  const { canonicalWorkspaceDir, plan, rewrites, signal, onStep } = params;
  const maxBytes = params.maxSingleFileBytes ?? LOCAL_ASSET_IMPORT_LIMITS.maxSingleFileBytes;
  signal?.throwIfAborted();

  // Revalidate destinations before ever joining them to the private backup root.
  for (const entry of plan.entries) {
    const raw = validateRawAssetImportPath(entry.rawRelPath);
    if (!entry.identity || entry.byteSha256 !== entry.identity.sha256Hex ||
        sha256Hex(entry.payload) !== entry.byteSha256 ||
        entry.targetRelPath !== computeDeterministicImportedAssetPath(raw.nfcRelPath, entry.byteSha256, entry.verifiedExt)) {
      throw new AssetImportPathError("PATH_UNSAFE", `Invalid asset import plan: ${entry.rawRelPath}`);
    }
  }
  for (const rw of rewrites) {
    if (rw.isImportedGltf) {
      const entry = plan.byRawRelPath.get(rw.relPath);
      if (entry?.verifiedExt !== "gltf" || entry.targetRelPath !== rw.finalRelPath ||
          entry.byteSha256 !== rw.identity.sha256Hex) {
        throw new AssetImportPathError("PATH_UNSAFE", "Unexpected glTF rewrite destination");
      }
    } else {
      assertTrackedSourcePath(rw.relPath);
    }
    if (sha256Hex(rw.originalContent) !== rw.identity.sha256Hex || Buffer.byteLength(rw.updatedContent) > maxBytes) {
      throw new AssetImportPathError("PATH_UNSAFE", `Invalid or oversized reference rewrite: ${rw.relPath}`);
    }
  }
  await assertNoSymlinkPath(canonicalWorkspaceDir, { leaf: "directory" });
  const canonicalRoot = await realpath(canonicalWorkspaceDir);
  const metaDir = path.join(canonicalRoot, ".pressmake");
  await mkdir(metaDir, { recursive: true });
  await assertNoSymlinkPath(metaDir, { leaf: "directory" });

  const txDir = await mkdtemp(path.join(metaDir, "asset-import-"));
  const backupDir = path.join(txDir, "backup");
  await mkdir(backupDir, { recursive: true });
  const backupRelDir = path.relative(canonicalRoot, backupDir).split(path.sep).join("/");

  const importedDirExistedBefore = await pathExistsOnDisk(path.join(canonicalRoot, "assets", "imported"));

  // Map rewritten content for imported glTF files (they get written directly to their target ASCII path).
  const importedGltfContentByTarget = new Map<string, Buffer>();
  const consumerFileRewrites: PlannedConsumerFileRewrite[] = [];
  for (const rw of rewrites) {
    if (rw.isImportedGltf) {
      importedGltfContentByTarget.set(rw.finalRelPath, Buffer.from(rw.updatedContent, "utf8"));
    } else {
      consumerFileRewrites.push(rw);
    }
  }

  const installed = new Map<string, SourceFileIdentity>();
  const displaced = new Map<string, { saved: string; identity: SourceFileIdentity }>();
  let preserveBackupOnCleanup = false;
  const absolute = (rel: string) => path.join(canonicalRoot, ...rel.split("/"));
  const conflict = (rel: string) => new WorkspaceEditConflictError(
    `Concurrent external edit during asset import: ${rel}`,
    { reason: "changed", changedFiles: [rel], changedFileCount: 1 },
  );
  const cleanupBackup = async () => {
    if (preserveBackupOnCleanup) return;
    // A process may have kept an editor handle to a displaced original during
    // the build. Never delete its late save along with our recovery files.
    for (const [rel, { saved, identity }] of displaced) {
      if (!await verifyDiskIdentityMatches(txDir, path.basename(saved), identity, maxBytes)) {
        preserveBackupOnCleanup = true;
        throw new WorkspaceEditConflictError(
          `Late edit of "${rel}" retained in ${path.relative(canonicalRoot, saved)}. Original backup: ${backupRelDir}`,
          { reason: "changed", changedFiles: [rel], changedFileCount: 1 },
        );
      }
    }
    await assertNoSymlinkPath(txDir, { leaf: "directory" });
    await rm(txDir, { recursive: true, force: true });
  };

  // A check followed by rename-over or unlink can destroy a racing editor save.
  // Claim the old inode into private storage, then verify what actually moved.
  // A hard link publishes the complete new file only if the destination is absent.
  const claim = async (
    rel: string,
    expected: SourceFileIdentity,
    abort?: AbortSignal,
    replacing = false,
  ) => {
    if (!await verifyDiskIdentityMatches(canonicalRoot, rel, expected, maxBytes, abort)) throw conflict(rel);
    const saved = path.join(txDir, randomUUID());
    const original = absolute(rel);
    await renameWithWindowsRetry(original, saved, abort, () => {
      assertNoSymlinkPathSync(original, { leaf: "file" });
      assertNoSymlinkPathSync(txDir, { leaf: "directory" });
      const st = lstatSync(original, { bigint: true });
      if (st.dev !== expected.dev || st.ino !== expected.ino ||
          st.mtimeNs !== expected.mtimeNs || st.ctimeNs !== expected.ctimeNs) throw conflict(rel);
    });
    try {
      // Keep the replace window free of asynchronous I/O. The old bytes were
      // hashed just before rename and verifyInstalled checks the saved file again.
      const held = lstatSync(saved, { bigint: true });
      if (!held.isFile() || held.dev !== expected.dev || held.ino !== expected.ino ||
          held.size !== BigInt(expected.size) || held.mtimeNs !== expected.mtimeNs) throw conflict(rel);
      if (!replacing && !await verifyDiskIdentityMatches(txDir, path.basename(saved), expected, maxBytes)) {
        throw conflict(rel);
      }
    } catch (err) {
      preserveBackupOnCleanup = true;
      await restoreClaim(rel, saved).catch(() => {});
      throw err;
    }
    return saved;
  };
  const restoreClaim = async (rel: string, saved: string) => {
    await ensureParentDirsNoSymlink(canonicalRoot, rel.split("/"));
    assertNoSymlinkPathSync(saved, { leaf: "file" });
    assertNoSymlinkPathSync(path.dirname(absolute(rel)), { leaf: "directory" });
    linkSync(saved, absolute(rel));
  };
  const install = async (rel: string, bytes: Buffer, replace?: SourceFileIdentity) => {
    signal?.throwIfAborted();
    const staged = path.join(txDir, randomUUID());
    await assertNoSymlinkPath(txDir, { leaf: "directory" });
    const handle = await open(staged, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o644);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const { identity } = await readWorkspaceFileWithIdentity(txDir, path.basename(staged), maxBytes, signal);
    if (identity.sha256Hex !== sha256Hex(bytes)) throw conflict(rel);
    const parent = await ensureParentDirsNoSymlink(canonicalRoot, rel.split("/"));
    if (replace) {
      displaced.set(rel, { saved: await claim(rel, replace, signal, true), identity: replace });
    }
    signal?.throwIfAborted();
    assertNoSymlinkPathSync(parent, { leaf: "directory" });
    assertNoSymlinkPathSync(staged, { leaf: "file" });
    try {
      linkSync(staged, absolute(rel));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw conflict(rel);
      throw err;
    }
    // Linking changes ctime. Record the installed inode before yielding to any editor.
    const st = lstatSync(staged, { bigint: true });
    installed.set(rel, { ...identity, ctimeNs: st.ctimeNs });
  };
  const verifyInstalled = async () => {
    for (const [rel, identity] of installed) {
      if (!await verifyDiskIdentityMatches(canonicalRoot, rel, identity, maxBytes, signal)) throw conflict(rel);
    }
    for (const [rel, { saved, identity }] of displaced) {
      if ((!installed.has(rel) && await pathExistsOnDisk(absolute(rel))) ||
          !await verifyDiskIdentityMatches(txDir, path.basename(saved), identity, maxBytes, signal)) {
        throw conflict(rel);
      }
    }
  };

  const rollbackOwnedChanges = async (rollbackSignal?: AbortSignal): Promise<void> => {
    const conflicts = new Set<string>();
    for (const [rel, identity] of [...installed].reverse()) {
      try {
        await claim(rel, identity, rollbackSignal);
      } catch {
        conflicts.add(rel);
      }
    }
    for (const [rel, { saved, identity }] of [...displaced].reverse()) {
      if (conflicts.has(rel)) continue;
      try {
        const intact = await verifyDiskIdentityMatches(txDir, path.basename(saved), identity, maxBytes);
        // Reattach even an edited original inode, keeping the pristine backup for recovery.
        await restoreClaim(rel, saved);
        if (!intact) conflicts.add(rel);
      } catch {
        conflicts.add(rel);
      }
    }
    if (!importedDirExistedBefore) {
      await removeEmptyDirsUpTo(canonicalRoot, "assets/imported/placeholder", true);
    }
    if (conflicts.size || preserveBackupOnCleanup) {
      preserveBackupOnCleanup = true;
      throw new WorkspaceEditConflictError(
        `Concurrent edits preserved during rollback (${[...conflicts].join(", ")}). Backup kept at ${backupRelDir}`,
        { reason: "changed", changedFiles: [...conflicts], changedFileCount: conflicts.size },
      );
    }
    await cleanupBackup();
  };

  try {
    // Step 1: Write restorable backup of all affected sources & consumer files BEFORE any workspace mutation.
    const backupManifest: {
      schemaVersion: 1;
      createdAt: string;
      assets: Array<{ rawRelPath: string; targetRelPath: string; sha256Hex: string }>;
      consumers: Array<{ relPath: string; sha256Hex: string }>;
    } = {
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      assets: [],
      consumers: [],
    };

    for (const entry of plan.entries) {
      signal?.throwIfAborted();
      const backupAbs = path.join(backupDir, ...entry.rawRelPath.split("/"));
      await assertNoSymlinkPath(backupDir, { leaf: "directory" });
      await ensureParentDirsNoSymlink(backupDir, path.relative(backupDir, backupAbs).split(path.sep));
      await writeFile(backupAbs, entry.payload, { flag: "wx", mode: 0o600 });
      backupManifest.assets.push({
        rawRelPath: entry.rawRelPath,
        targetRelPath: entry.targetRelPath,
        sha256Hex: entry.byteSha256,
      });
    }

    for (const rw of consumerFileRewrites) {
      signal?.throwIfAborted();
      const backupAbs = path.join(backupDir, ...rw.relPath.split("/"));
      await assertNoSymlinkPath(backupDir, { leaf: "directory" });
      await ensureParentDirsNoSymlink(backupDir, path.relative(backupDir, backupAbs).split(path.sep));
      await writeFile(backupAbs, Buffer.from(rw.originalContent, "utf8"), { flag: "wx", mode: 0o600 });
      backupManifest.consumers.push({
        relPath: rw.relPath,
        sha256Hex: rw.identity.sha256Hex,
      });
    }
    await writeFile(
      path.join(txDir, "manifest.json"),
      `${JSON.stringify(backupManifest, null, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );

    // Step 2: Re-verify every source file & consumer file identity + target non-existence BEFORE mutating disk!
    await onStep?.({ phase: "before_install_targets" });
    for (const entry of plan.entries) {
      signal?.throwIfAborted();
      if (!entry.identity) {
        throw new AssetImportPathError("PATH_UNSAFE", `Missing verified disk identity for "${entry.rawRelPath}"`);
      }
      const ok = await verifyDiskIdentityMatches(canonicalRoot, entry.rawRelPath, entry.identity, maxBytes, signal);
      if (!ok) {
        throw new WorkspaceEditConflictError(
          `External edit changed "${entry.rawRelPath}" before import install; external edits were preserved.`,
          { reason: "changed", changedFiles: [entry.rawRelPath], changedFileCount: 1 },
        );
      }
      const targetAbs = path.join(canonicalRoot, ...entry.targetRelPath.split("/"));
      if (await pathExistsOnDisk(targetAbs)) {
        throw new AssetImportPathError(
          "OVERWRITE_FORBIDDEN",
          `Target asset path "${entry.targetRelPath}" already exists on disk`,
          { targetRelPath: entry.targetRelPath },
        );
      }
    }
    for (const rw of consumerFileRewrites) {
      signal?.throwIfAborted();
      const ok = await verifyDiskIdentityMatches(canonicalRoot, rw.relPath, rw.identity, maxBytes, signal);
      if (!ok) {
        throw new WorkspaceEditConflictError(
          `External edit changed "${rw.relPath}" before reference rewrite; external edits were preserved.`,
          { reason: "changed", changedFiles: [rw.relPath], changedFileCount: 1 },
        );
      }
    }

    // Step 3: Publish complete staged files with exclusive destination links.
    for (const entry of plan.entries) {
      signal?.throwIfAborted();
      const bytesToWrite = importedGltfContentByTarget.get(entry.targetRelPath) ?? entry.payload;
      await install(entry.targetRelPath, bytesToWrite);
    }
    await onStep?.({ phase: "after_install_targets" });

    // Step 4: Atomically rewrite consumer files, re-verifying identity right before each write.
    for (const rw of consumerFileRewrites) {
      signal?.throwIfAborted();
      await onStep?.({ phase: "before_write_consumer", relPath: rw.relPath });
      await install(rw.relPath, Buffer.from(rw.updatedContent, "utf8"), rw.identity);
    }

    // Step 5: Remove original moved source files ONLY AFTER re-verifying identity!
    for (const entry of plan.entries) {
      signal?.throwIfAborted();
      await onStep?.({ phase: "before_unlink_source", relPath: entry.rawRelPath });
      const saved = await claim(entry.rawRelPath, entry.identity!, signal);
      displaced.set(entry.rawRelPath, { saved, identity: entry.identity! });
      await removeEmptyDirsUpTo(canonicalRoot, entry.rawRelPath, true);
    }

    await onStep?.({ phase: "after_install_complete" });
    await verifyInstalled();

    return {
      backupDir,
      backupRelDir,
      plan,
      rewrites,
      rollbackOwnedChanges,
      verifyInstalled,
      cleanupBackup,
    };
  } catch (err) {
    try {
      await rollbackOwnedChanges();
    } catch (rollbackErr) {
      if (rollbackErr instanceof WorkspaceEditConflictError) {
        throw rollbackErr;
      }
      // Preserve primary failure while keeping backup intact on unexpected rollback error.
      preserveBackupOnCleanup = true;
    }
    throw err;
  }
}
