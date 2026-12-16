import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  rmdir,
  unlink,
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
  SandboxViolationError,
  WorkspaceEditConflictError,
  assertLocalNonNetworkRoot,
  assertNoSymlinkPath,
  ensureParentDirsNoSymlink,
  inspectGlbBufferAsync,
  isOutsideRoot,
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
import { decodeUtf8, probeAudioAsset, sha256Hex } from "@pressmake/protocol/node";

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
const EXR_MAGIC = Buffer.from([0x76, 0x2f, 0x31, 0x01]);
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

const KNOWN_DISGUISE_CHECK_EXTENSIONS = new Set([
  ...IMPORTABLE_MEDIA_EXTENSIONS,
  ".bin",
  ".env",
  ".pem",
  ".key",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".map",
  ".json",
  ".txt",
  ".js",
  ".ts",
  ".html",
  ".css",
  ".exe",
  ".sh",
  ".zip",
]);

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
  readonly identity?: SourceFileIdentity;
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

  const nfkcLowerPath = nfkcRelPath.toLowerCase();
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

  // Run secret file path check BEFORE any hashing/mapping (preserving exact `assets/env/` exception).
  for (const candidate of [rawRelPath, nfcRelPath, nfkcRelPath]) {
    const secretCheck = detectBlockedSecretFilePath(candidate, "file");
    if (secretCheck.blocked) {
      throw new AssetImportPathError("SECRET_FILE_BLOCKED", secretCheck.reason, { path: rawRelPath });
    }
  }

  const declaredExt = getLowercaseExtension(nfkcRelPath);
  if (!declaredExt) {
    throw new AssetImportPathError("EXTENSION_NOT_ALLOWED", `Asset file is missing an allowed media extension: ${rawRelPath}`);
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
  if (boxSize < 16 || boxSize > bytes.byteLength) return false;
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
  return headerSlice.includes("webm");
}

function isRadianceHdrBytes(bytes: Buffer): boolean {
  if (bytes.byteLength < 24) return false;
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 512)).toString("latin1");
  return (head.startsWith("#?RADIANCE") || head.startsWith("#?RGBE")) && /FORMAT=32-bit_rle_(?:rgbe|xyze)/i.test(head);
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
  const maxBytes = params.maxSingleFileBytes ?? CLOUD_LIMITS.maxSingleFileBytes;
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
      probed = probeImageBytes(bytes);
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
    if (bytes.byteLength < 80 || !bytes.subarray(0, 12).equals(KTX2_MAGIC)) {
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
    if (!/<svg[\s>]/i.test(text)) {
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
      readGlbDocument(bytes);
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
    if (typeof version !== "string" || !version.trim()) {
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

  if (ext === ".hdr") {
    if (!isRadianceHdrBytes(bytes)) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `File "${rawRelPath}" is not a valid Radiance HDR image`, {
        path: rawRelPath,
      });
    }
    return { verifiedExt: "hdr", mediaType: "application/octet-stream", declaredExt: ext };
  }

  if (ext === ".exr") {
    if (bytes.byteLength < 32 || !bytes.subarray(0, 4).equals(EXR_MAGIC)) {
      throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `File "${rawRelPath}" is not a valid OpenEXR image`, {
        path: rawRelPath,
      });
    }
    return { verifiedExt: "exr", mediaType: "application/octet-stream", declaredExt: ext };
  }

  if (ext === ".woff2") {
    if (bytes.byteLength < 48 || !bytes.subarray(0, 4).equals(WOFF2_MAGIC)) {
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
  const baseName = path.basename(params.sourceFilePath);
  const secretCheck = detectBlockedSecretFilePath(baseName, "file");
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
  if (!KNOWN_DISGUISE_CHECK_EXTENSIONS.has(declaredExt) || !IMPORTABLE_MEDIA_EXTENSIONS.has(declaredExt)) {
    throw new AssetImportPathError(
      "EXTENSION_NOT_ALLOWED",
      `Local asset file "${baseName}" has unsupported extension "${declaredExt}"`,
    );
  }
  const expectedExts =
    params.expectedKind === "image"
      ? new Set([".png", ".jpg", ".jpeg", ".webp"])
      : params.expectedKind === "audio"
        ? new Set([".wav", ".mp3", ".ogg", ".flac", ".m4a"])
        : new Set([".glb"]);
  if (!expectedExts.has(declaredExt)) {
    throw new AssetImportPathError(
      "MEDIA_FORMAT_MISMATCH",
      `Local ${params.expectedKind} asset "${baseName}" has incompatible extension "${declaredExt}"`,
    );
  }
  return verifyImportedMediaBytes({
    rawRelPath: baseName,
    declaredExt,
    bytes: params.bytes,
    ...(params.maxSingleFileBytes !== undefined ? { maxSingleFileBytes: params.maxSingleFileBytes } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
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
      if (!dirSet.has(prefix)) dirSet.set(prefix, item.display);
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
  const maxSingleFileBytes = options.limits?.maxSingleFileBytes ?? CLOUD_LIMITS.maxSingleFileBytes;
  const maxTotalBytes = options.limits?.maxTotalBytes ?? CLOUD_LIMITS.maxTotalBytes;
  const maxFiles = options.limits?.maxFiles ?? CLOUD_LIMITS.maxFilesPerRelease;
  const maxPathLength = options.limits?.maxPathLength ?? CLOUD_LIMITS.maxPathLength;
  const maxPathDepth = options.limits?.maxPathDepth ?? CLOUD_LIMITS.maxPathDepth;

  const existingPaths = options.existingWorkspacePaths ?? [];
  const existingNfcSet = new Map<string, string>();
  const existingNfkcLowerSet = new Map<string, string>();
  for (const existing of existingPaths) {
    const nfc = existing.normalize("NFC");
    const nfkcLower = existing.normalize("NFKC").toLowerCase();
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

  const candidateRawSet = new Set(candidates.map((c) => c.rawRelPath));
  const candidateNfcSet = new Map<string, string>();
  const candidateNfkcLowerSet = new Map<string, string>();

  const validatedInputs: Array<{
    readonly input: AssetImportCandidateInput;
    readonly validated: ValidatedRawImportPath;
  }> = [];

  for (const input of candidates) {
    options.signal?.throwIfAborted();
    const validated = validateRawAssetImportPath(input.rawRelPath, { maxPathLength, maxPathDepth });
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

    validatedInputs.push({ input, validated });
  }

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
    untouchedNfkcLowerSet.set(untouched.normalize("NFKC").toLowerCase(), untouched);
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

    const byteSha256 = input.identity?.sha256Hex ?? sha256Hex(input.bytes);
    const targetRelPath = computeDeterministicImportedAssetPath(
      validated.nfcRelPath,
      byteSha256,
      verified.verifiedExt,
    );
    const targetNfkcLower = targetRelPath.normalize("NFKC").toLowerCase();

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
      ...(input.identity ? { identity: input.identity } : {}),
      payload: input.bytes,
    };

    entries.push(entry);
    byRawRelPath.set(entry.rawRelPath, entry);
    byNfcRelPath.set(entry.nfcRelPath, entry);
    byTargetRelPath.set(entry.targetRelPath, entry);
  }

  // Enforce file/directory prefix collision checks across the final post-import tree!
  assertNoFileDirectoryPrefixCollisions([
    ...untouchedExistingPaths.map((p) => ({ nfkcLower: p.normalize("NFKC").toLowerCase(), display: p })),
    ...entries.map((e) => ({ nfkcLower: e.targetRelPath.normalize("NFKC").toLowerCase(), display: e.targetRelPath })),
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

    const afterRead = await handle.stat({ bigint: true });
    if (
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
        sha256Hex: sha256Hex(bytes),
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
        if (depth + 1 > (options.limits?.maxPathDepth ?? CLOUD_LIMITS.maxPathDepth)) {
          throw new AssetImportPathError(
            "LIMIT_EXCEEDED",
            `Directory depth exceeds maximum (${options.limits?.maxPathDepth ?? CLOUD_LIMITS.maxPathDepth}): ${rel}`,
            { path: rel },
          );
        }
        await walk(full, rel, depth + 1);
      } else if (st.isFile()) {
        allTrackedFiles.push(rel);
        if (rel.startsWith("assets/") && !isOfflineArtSourcePath(rel)) {
          if (isAlreadySafeAsciiAssetPath(rel)) {
            safeAssetFiles.push(rel);
          } else {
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

async function writeFileExclusiveVerified(
  canonicalRoot: string,
  relPosixPath: string,
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<{ readonly absPath: string; readonly dev: bigint; readonly ino: bigint; readonly sha256Hex: string }> {
  signal?.throwIfAborted();
  const segments = relPosixPath.split("/");
  await ensureParentDirsNoSymlink(canonicalRoot, segments);
  const absPath = path.join(canonicalRoot, ...segments);
  const handle = await open(
    absPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW,
    0o644,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    const st = await handle.stat({ bigint: true });
    return {
      absPath,
      dev: st.dev,
      ino: st.ino,
      sha256Hex: sha256Hex(bytes),
    };
  } catch (err) {
    await handle.close().catch(() => {});
    await unlink(absPath).catch(() => {});
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function atomicReplaceExistingFile(
  canonicalRoot: string,
  relPosixPath: string,
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<{ readonly sha256Hex: string; readonly dev: bigint; readonly ino: bigint }> {
  signal?.throwIfAborted();
  const segments = relPosixPath.split("/");
  const parentDir = await ensureParentDirsNoSymlink(canonicalRoot, segments);
  const destPath = path.join(canonicalRoot, ...segments);
  const tempPath = path.join(parentDir, `.pm-import-tmp-${randomUUID()}`);
  const handle = await open(
    tempPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW,
    0o644,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await renameWithWindowsRetry(tempPath, destPath, signal);
    const st = await lstat(destPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SandboxViolationError(`Replaced file failed regular-file verification: ${relPosixPath}`);
    }
    return { sha256Hex: sha256Hex(bytes), dev: st.dev, ino: st.ino };
  } catch (err) {
    await unlink(tempPath).catch(() => {});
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
  const maxBytes = params.maxSingleFileBytes ?? CLOUD_LIMITS.maxSingleFileBytes;
  signal?.throwIfAborted();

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

  // Track owned disk mutations for precise rollback that NEVER clobbers concurrent external edits.
  const createdTargets: Array<{ readonly relPath: string; readonly sha256Hex: string }> = [];
  const modifiedConsumers: Array<{
    readonly relPath: string;
    readonly backupAbsPath: string;
    readonly newSha256Hex: string;
  }> = [];
  const removedSources: Array<{
    readonly relPath: string;
    readonly backupAbsPath: string;
  }> = [];

  let preserveBackupOnCleanup = false;

  const rollbackOwnedChanges = async (rollbackSignal?: AbortSignal): Promise<void> => {
    const conflictFiles: string[] = [];

    // 1. Restore removed original source files ONLY if path is still empty.
    for (let i = removedSources.length - 1; i >= 0; i--) {
      const removed = removedSources[i]!;
      const destAbs = path.join(canonicalRoot, ...removed.relPath.split("/"));
      if (await pathExistsOnDisk(destAbs)) {
        conflictFiles.push(removed.relPath);
        preserveBackupOnCleanup = true;
        continue;
      }
      const backupBytes = await readFileNoSymlink(removed.backupAbsPath);
      await ensureParentDirsNoSymlink(canonicalRoot, removed.relPath.split("/"));
      await writeFileExclusiveVerified(canonicalRoot, removed.relPath, backupBytes, rollbackSignal);
    }

    // 2. Restore modified consumer files ONLY if disk still holds our exact post-install bytes.
    for (let i = modifiedConsumers.length - 1; i >= 0; i--) {
      const mod = modifiedConsumers[i]!;
      let currentMatches = false;
      try {
        const live = await readWorkspaceFileWithIdentity(canonicalRoot, mod.relPath, maxBytes, rollbackSignal);
        currentMatches = live.identity.sha256Hex === mod.newSha256Hex;
      } catch {
        currentMatches = false;
      }
      if (!currentMatches) {
        conflictFiles.push(mod.relPath);
        preserveBackupOnCleanup = true;
        continue;
      }
      const backupBytes = await readFileNoSymlink(mod.backupAbsPath);
      await atomicReplaceExistingFile(canonicalRoot, mod.relPath, backupBytes, rollbackSignal);
    }

    // 3. Remove newly created targets ONLY if disk still holds our exact written bytes.
    for (let i = createdTargets.length - 1; i >= 0; i--) {
      const created = createdTargets[i]!;
      let currentMatches = false;
      try {
        const live = await readWorkspaceFileWithIdentity(canonicalRoot, created.relPath, maxBytes, rollbackSignal);
        currentMatches = live.identity.sha256Hex === created.sha256Hex;
      } catch {
        currentMatches = false;
      }
      if (!currentMatches) {
        conflictFiles.push(created.relPath);
        preserveBackupOnCleanup = true;
        continue;
      }
      await unlink(path.join(canonicalRoot, ...created.relPath.split("/"))).catch(() => {});
    }

    if (!importedDirExistedBefore) {
      await removeEmptyDirsUpTo(canonicalRoot, "assets/imported/placeholder", true);
    }

    if (!preserveBackupOnCleanup) {
      await rm(txDir, { recursive: true, force: true }).catch(() => {});
    }

    if (conflictFiles.length > 0) {
      throw new WorkspaceEditConflictError(
        `Concurrent external edit detected during rollback; external changes were preserved (${conflictFiles.join(", ")}). Backup kept at ${backupRelDir}`,
        {
          reason: "changed",
          changedFiles: [...new Set(conflictFiles)],
          changedFileCount: new Set(conflictFiles).size,
        },
      );
    }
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

    const sourceBackupAbs = new Map<string, string>();
    for (const entry of plan.entries) {
      signal?.throwIfAborted();
      const backupAbs = path.join(backupDir, ...entry.rawRelPath.split("/"));
      await mkdir(path.dirname(backupAbs), { recursive: true });
      await writeFile(backupAbs, entry.payload, { flag: "wx", mode: 0o600 });
      sourceBackupAbs.set(entry.rawRelPath, backupAbs);
      backupManifest.assets.push({
        rawRelPath: entry.rawRelPath,
        targetRelPath: entry.targetRelPath,
        sha256Hex: entry.byteSha256,
      });
    }

    const consumerBackupAbs = new Map<string, string>();
    for (const rw of consumerFileRewrites) {
      signal?.throwIfAborted();
      const backupAbs = path.join(backupDir, ...rw.relPath.split("/"));
      await mkdir(path.dirname(backupAbs), { recursive: true });
      await writeFile(backupAbs, Buffer.from(rw.originalContent, "utf8"), { flag: "wx", mode: 0o600 });
      consumerBackupAbs.set(rw.relPath, backupAbs);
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

    // Step 3: Install new ASCII target files exclusively (O_CREAT | O_EXCL).
    for (const entry of plan.entries) {
      signal?.throwIfAborted();
      const bytesToWrite = importedGltfContentByTarget.get(entry.targetRelPath) ?? entry.payload;
      const written = await writeFileExclusiveVerified(canonicalRoot, entry.targetRelPath, bytesToWrite, signal);
      createdTargets.push({ relPath: entry.targetRelPath, sha256Hex: written.sha256Hex });
    }
    await onStep?.({ phase: "after_install_targets" });

    // Step 4: Atomically rewrite consumer files, re-verifying identity right before each write.
    for (const rw of consumerFileRewrites) {
      signal?.throwIfAborted();
      await onStep?.({ phase: "before_write_consumer", relPath: rw.relPath });
      const stillMatches = await verifyDiskIdentityMatches(canonicalRoot, rw.relPath, rw.identity, maxBytes, signal);
      if (!stillMatches) {
        throw new WorkspaceEditConflictError(
          `Concurrent external edit modified "${rw.relPath}" during import; external edits were preserved.`,
          { reason: "changed", changedFiles: [rw.relPath], changedFileCount: 1 },
        );
      }
      const nextBytes = Buffer.from(rw.updatedContent, "utf8");
      const replaced = await atomicReplaceExistingFile(canonicalRoot, rw.relPath, nextBytes, signal);
      modifiedConsumers.push({
        relPath: rw.relPath,
        backupAbsPath: consumerBackupAbs.get(rw.relPath)!,
        newSha256Hex: replaced.sha256Hex,
      });
    }

    // Step 5: Remove original moved source files ONLY AFTER re-verifying identity!
    for (const entry of plan.entries) {
      signal?.throwIfAborted();
      await onStep?.({ phase: "before_unlink_source", relPath: entry.rawRelPath });
      const stillMatches = await verifyDiskIdentityMatches(canonicalRoot, entry.rawRelPath, entry.identity!, maxBytes, signal);
      if (!stillMatches) {
        throw new WorkspaceEditConflictError(
          `Concurrent external edit modified "${entry.rawRelPath}" during import; external edits were preserved.`,
          { reason: "changed", changedFiles: [entry.rawRelPath], changedFileCount: 1 },
        );
      }
      const origAbs = path.join(canonicalRoot, ...entry.rawRelPath.split("/"));
      await unlink(origAbs);
      removedSources.push({
        relPath: entry.rawRelPath,
        backupAbsPath: sourceBackupAbs.get(entry.rawRelPath)!,
      });
      await removeEmptyDirsUpTo(canonicalRoot, entry.rawRelPath, true);
    }

    await onStep?.({ phase: "after_install_complete" });

    return {
      backupDir,
      backupRelDir,
      plan,
      rewrites,
      rollbackOwnedChanges,
      cleanupBackup: async () => {
        if (!preserveBackupOnCleanup) {
          await rm(txDir, { recursive: true, force: true }).catch(() => {});
        }
      },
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

async function readFileNoSymlink(absPath: string): Promise<Buffer> {
  await assertNoSymlinkPath(absPath, { leaf: "file" });
  const handle = await open(absPath, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
