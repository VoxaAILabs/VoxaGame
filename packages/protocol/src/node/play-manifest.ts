import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { z } from "zod";
import type { BuiltArtifact } from "../artifact.js";
import { assertSafeRelativePosixPath, canonicalJson } from "../codec.js";
import { DesignConstraintsSchema } from "../creative.js";
import {
  PlayDeclarationsSchema,
  PlayDigestSchema,
  PlayIdSchema,
  PlayReleaseIdSchema,
  VOXA_PLAY_VERSION,
  type PlayDeclarations,
} from "../play/index.js";

export type PlayManifestStage = "first_paint" | "first_interactive" | "next_segment" | "high_detail";
export type PlayTransferTier = "fast" | "enhanced" | "heavy";

export interface PlayManifestFileEntry {
  readonly path: string;
  readonly digest: string;
  readonly bytes: number;
  readonly mime: string;
  readonly estimatedTransferBytes: number;
  readonly stage: PlayManifestStage;
  readonly alternatives?: readonly string[];
}

export interface PlaySharedRuntimeConfig {
  readonly version: string;
  readonly digest: string;
  readonly dependencyLock: string;
  readonly singleton: boolean;
  readonly fallback: string;
}

export interface PlayManifestSplashConfig {
  readonly poster: {
    readonly digest: string;
    readonly extension: "jpg" | "webp" | "png";
  };
  readonly recordingDigest?: string;
  readonly aspectRatio: number;
  readonly focalPoint: {
    readonly x: number;
    readonly y: number;
  };
  readonly scene: string;
  readonly startCondition: "title" | "verified_instant";
  readonly firstInteractiveBytes: number;
}

export interface PlayManifestRemixConfig {
  readonly allowed: boolean;
  readonly editableSnapshot: boolean;
  readonly sourceReleaseId?: string;
  readonly attribution?: string;
}

export interface PlayManifestOutput extends PlayDeclarations {
  readonly schemaVersion: 1;
  readonly releaseId: string;
  readonly projectId: string | null;
  readonly artifactDigest: string;
  readonly entry: string;
  readonly engine: "phaser-2d" | "three-3d";
  readonly runtimeVersion: string;
  readonly contractVersion: typeof VOXA_PLAY_VERSION;
  readonly splash: PlayManifestSplashConfig;
  readonly files: readonly PlayManifestFileEntry[];
  readonly sharedRuntime?: PlaySharedRuntimeConfig;
  readonly remix: PlayManifestRemixConfig;
}

export interface PlayFileCompressionMetric {
  readonly path: string;
  readonly rawBytes: number;
  readonly brotliBytes: number;
  readonly gzipBytes: number;
  readonly estimatedTransferBytes: number;
  readonly compressible: boolean;
}

export interface PlayTransferBudgetReport {
  readonly tier: PlayTransferTier;
  readonly entryTransferBytes: number;
  readonly firstPaintTransferBytes: number;
  readonly firstInteractiveTransferBytes: number;
  readonly nextSegmentTransferBytes: number;
  readonly highDetailTransferBytes: number;
  readonly totalRawBytes: number;
  readonly totalEstimatedTransferBytes: number;
  readonly exceedsInstantPlayBudget: boolean;
  readonly exceedsEntryTarget: boolean;
  readonly warnings: readonly string[];
  readonly thresholds: {
    readonly entryTargetBytes: number;
    readonly fastTierMaxBytes: number;
    readonly enhancedTierMaxBytes: number;
  };
}

export interface PlayManifestBuildOptions {
  readonly releaseId?: string;
  readonly buildId?: string;
  readonly projectId?: string | null;
  readonly scene?: string;
  readonly startCondition?: "title" | "verified_instant";
  readonly poster?: { readonly digest: string; readonly extension: "jpg" | "webp" | "png" };
  readonly recordingDigest?: string;
  readonly aspectRatio?: number;
  readonly focalPoint?: { readonly x: number; readonly y: number };
  readonly declarations?: Partial<PlayDeclarations>;
  readonly stageOverrides?: Readonly<Record<string, PlayManifestStage>>;
  readonly fileAlternatives?: Readonly<Record<string, readonly string[]>>;
  readonly sharedRuntime?: PlaySharedRuntimeConfig;
  readonly remix?: Partial<PlayManifestRemixConfig>;
  readonly brotliQuality?: number;
  readonly designConstraintsPath?: string;
}

export interface PlayManifestPackage {
  readonly manifest: PlayManifestOutput;
  readonly manifestDigest: string;
  readonly buildId?: string;
  readonly budget: PlayTransferBudgetReport;
  readonly fileMetrics: readonly PlayFileCompressionMetric[];
}

const PLAY_ALLOWED_EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ktx2": "image/ktx2",
  ".svg": "image/svg+xml",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".webm": "audio/webm",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".u8z": "application/octet-stream",
  ".hdr": "application/octet-stream",
  ".exr": "application/octet-stream",
};

const PLAY_COMPRESSIBLE_TEXT_EXTENSIONS = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".txt",
  ".svg",
  ".gltf",
]);

const PLAY_AUDIO_EXTENSIONS = new Set([".ogg", ".mp3", ".flac", ".m4a", ".webm", ".wav"]);
const PLAY_LONG_AUDIO_THRESHOLD_BYTES = 256 * 1024;
const PLAY_PRIVATE_ROOT_RE = /(?:^|[\s/])(?:tenant\/[^/]+\/(?:cas|manifest)|staging)\//i;
const PLAY_EXTERNAL_URL_RE = /(?:^|[\s/])(?:https?:|ftp:|file:|data:|javascript:|blob:|\/\/)/i;
const PLAY_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,159}$/;

const PlaySafePathSchema = z.string().refine((relPath) => {
  if (PLAY_PRIVATE_ROOT_RE.test(relPath) || PLAY_EXTERNAL_URL_RE.test(relPath)) return false;
  if (relPath.length > 240 || relPath.split("/").length > 8) return false;
  try {
    return assertSafeRelativePosixPath(relPath) === relPath;
  } catch {
    return false;
  }
}, "Unsafe relative play artifact path");

const PlayVersionSchema = z.string().regex(PLAY_VERSION_RE).refine(
  (value) => !PLAY_EXTERNAL_URL_RE.test(value),
  "External URLs are forbidden in version strings",
);

const PlayStageValueSchema = z.enum(["first_paint", "first_interactive", "next_segment", "high_detail"]);
const PlayCountSchema = z.number().int().nonnegative().safe();
const PlayFractionSchema = z.number().min(0).max(1);

const PlaySharedRuntimeSchema = z.object({
  version: PlayVersionSchema,
  digest: PlayDigestSchema,
  dependencyLock: PlayDigestSchema,
  singleton: z.boolean(),
  fallback: PlaySafePathSchema,
}).strict();

const PlayManifestFileSchema = z.object({
  path: PlaySafePathSchema,
  digest: PlayDigestSchema,
  bytes: PlayCountSchema,
  mime: z.string().min(1).max(96).regex(/^[ -~]+$/),
  estimatedTransferBytes: PlayCountSchema,
  stage: PlayStageValueSchema,
  alternatives: z.array(PlaySafePathSchema).max(8).optional(),
}).strict();

/**
 * Classifies a sealed build output file into a staged loading group without
 * hardcoding game IDs. Entry HTML is always forced into `first_paint`.
 */
export function classifyPlayFileStage(
  relPath: string,
  entryPath: string,
  rawBytes: number,
  options?: {
    readonly entryLinkedPaths?: ReadonlySet<string>;
    readonly stageOverrides?: Readonly<Record<string, PlayManifestStage>>;
  },
): PlayManifestStage {
  if (relPath === entryPath) return "first_paint";
  const override = options?.stageOverrides?.[relPath];
  if (override) return override;

  const lower = relPath.toLowerCase();
  const ext = path.posix.extname(lower);
  if (
    relPath === "assets/main.js" ||
    relPath === "assets/style.css" ||
    options?.entryLinkedPaths?.has(relPath)
  ) {
    return "first_paint";
  }

  if (
    ext === ".hdr" ||
    ext === ".exr" ||
    /(?:^|\/)(?:hdri|envmap|envmaps|lightmap|lightmaps|high[-_]?detail|lod0)(?:\/|$)/.test(lower) ||
    /(?:^|[/_-])(?:4k|2k|uhd|high[-_]?res|high[-_]?detail|lod0)\.[a-z0-9]+$/.test(lower)
  ) {
    return "high_detail";
  }

  if (
    /(?:^|\/)(?:kart-fleet|opponents?|rivals?|fleet|next[-_]?segment|bgm|music|soundtrack|ambient)(?:\/|$)/.test(lower) ||
    /(?:^|[/_-])(?:boss|titan-boss|upgrade|relic|card-frame|stage[-_]?(?:[2-9]|\d{2,})|level[-_]?(?:[2-9]|\d{2,})|bgm|music)/.test(lower) ||
    (PLAY_AUDIO_EXTENSIONS.has(ext) && rawBytes > PLAY_LONG_AUDIO_THRESHOLD_BYTES)
  ) {
    return "next_segment";
  }

  return "first_interactive";
}

function extractEntryLinkedAssetPaths(htmlText: string): Set<string> {
  const linked = new Set<string>();
  const attrRe = /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(htmlText)) !== null) {
    const raw = match[1]?.trim() ?? "";
    if (!raw || raw.startsWith("data:") || PLAY_EXTERNAL_URL_RE.test(raw)) continue;
    const normalized = raw.replace(/^\.\//, "");
    if (/^assets\/[A-Za-z0-9._/@-]+$/.test(normalized)) {
      linked.add(normalized);
    }
  }
  return linked;
}

function detectOrientationFromHtml(htmlText: string): "portrait" | "responsive" | "landscape" {
  const metaRe = /<meta\b[^>]*\bname\s*=\s*["']pressmake-orientation["'][^>]*\bcontent\s*=\s*["'](landscape|portrait)["'][^>]*>/i;
  const reverseMetaRe = /<meta\b[^>]*\bcontent\s*=\s*["'](landscape|portrait)["'][^>]*\bname\s*=\s*["']pressmake-orientation["'][^>]*>/i;
  const attrRe = /\bdata-pressmake-orientation\s*=\s*["'](landscape|portrait)["']/i;
  const match = metaRe.exec(htmlText) ?? reverseMetaRe.exec(htmlText) ?? attrRe.exec(htmlText);
  const value = match?.[1]?.toLowerCase();
  if (value === "landscape" || value === "portrait") return value;
  return "responsive";
}

function trimExperienceLabel(input: string | undefined, fallback: string): string {
  const cleaned = (input ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.length <= 240 ? cleaned : `${cleaned.slice(0, 237)}...`;
}

function deriveReleaseId(options: { readonly releaseId?: string; readonly buildId?: string; readonly artifactDigest: string }): string {
  if (options.releaseId !== undefined) {
    return PlayReleaseIdSchema.parse(options.releaseId);
  }
  if (options.buildId) {
    const normalized = options.buildId.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (normalized.length >= 12 && normalized.length <= 32) {
      return PlayReleaseIdSchema.parse(normalized);
    }
  }
  return PlayReleaseIdSchema.parse(`b${options.artifactDigest.slice(0, 15)}`);
}

interface PlayTransferLimits {
  readonly entryTargetBytes: number;
  readonly fastTierMaxBytes: number;
  readonly enhancedTierMaxBytes: number;
  readonly maxSingleFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxFilesPerRelease: number;
}

/** Bind the adapter's limits and sealed path checks once, before accepting build options. */
export function createPlayManifestBuilder({
  limits,
  verifyInsideRootNoSymlink,
  sha256Hex,
}: {
  readonly limits: PlayTransferLimits;
  readonly verifyInsideRootNoSymlink: (filePath: string, canonicalRoot: string) => Promise<string>;
  readonly sha256Hex: (data: Uint8Array | string) => string;
}) {
  const PlayManifestOutputSchema = z.object({
    releaseId: PlayReleaseIdSchema,
    artifactDigest: PlayDigestSchema,
    contractVersion: z.literal(VOXA_PLAY_VERSION),
    ...PlayDeclarationsSchema.shape,
    schemaVersion: z.literal(1),
    projectId: PlayIdSchema.nullable(),
    entry: PlaySafePathSchema,
    engine: z.enum(["phaser-2d", "three-3d"]),
    runtimeVersion: PlayVersionSchema,
    splash: z.object({
      poster: z.object({
        digest: PlayDigestSchema,
        extension: z.enum(["jpg", "webp", "png"]),
      }).strict(),
      recordingDigest: PlayDigestSchema.optional(),
      aspectRatio: z.number().positive().finite(),
      focalPoint: z.object({
        x: PlayFractionSchema,
        y: PlayFractionSchema,
      }).strict(),
      scene: z.string().min(1).max(128),
      startCondition: z.enum(["title", "verified_instant"]),
      firstInteractiveBytes: PlayCountSchema,
    }).strict(),
    files: z.array(PlayManifestFileSchema).min(1).max(limits.maxFilesPerRelease),
    sharedRuntime: PlaySharedRuntimeSchema.optional(),
    remix: z.object({
      allowed: z.boolean(),
      editableSnapshot: z.boolean(),
      sourceReleaseId: PlayReleaseIdSchema.optional(),
      attribution: z.string().max(180).refine((value) => !PLAY_PRIVATE_ROOT_RE.test(value)).optional(),
    }).strict(),
  }).strict().refine((manifest) => {
    const pathSet = new Set(manifest.files.map((item) => item.path));
    const lowerSet = new Set(manifest.files.map((item) => item.path.toLowerCase()));
    const totalBytes = manifest.files.reduce((sum, item) => sum + item.bytes, 0);
    return (
      pathSet.size === manifest.files.length &&
      lowerSet.size === manifest.files.length &&
      Number.isSafeInteger(totalBytes) &&
      totalBytes > 0 &&
      totalBytes <= limits.maxTotalBytes &&
      manifest.files.every((item) => item.bytes <= limits.maxSingleFileBytes) &&
      manifest.files.some((item) => item.path === manifest.entry && item.stage === "first_paint" && item.bytes > 0) &&
      (!manifest.sharedRuntime || pathSet.has(manifest.sharedRuntime.fallback)) &&
      manifest.files.every(
        (item) => !item.alternatives || item.alternatives.every((alt) => alt !== item.path && pathSet.has(alt)),
      )
    );
  }, "Invalid PlayManifest file graph or limits");

  /**
   * Evaluates instant-play transfer budgets across all stages. Exceeding fast or
   * enhanced instant-play budgets flags the build as `heavy` without ever blocking
   * ordinary author publishing.
   */
  function evaluatePlayTransferBudget(
    files: readonly PlayManifestFileEntry[],
  ): PlayTransferBudgetReport {
    let entryTransferBytes = 0;
    let firstPaintTransferBytes = 0;
    let firstInteractiveOnlyBytes = 0;
    let nextSegmentTransferBytes = 0;
    let highDetailTransferBytes = 0;
    let totalRawBytes = 0;
    let totalEstimatedTransferBytes = 0;

    for (const file of files) {
      totalRawBytes += file.bytes;
      totalEstimatedTransferBytes += file.estimatedTransferBytes;
      const ext = path.posix.extname(file.path).toLowerCase();
      if (file.stage === "first_paint") {
        firstPaintTransferBytes += file.estimatedTransferBytes;
        if (ext === ".html" || ext === ".js" || ext === ".mjs" || ext === ".css") {
          entryTransferBytes += file.estimatedTransferBytes;
        }
      } else if (file.stage === "first_interactive") {
        firstInteractiveOnlyBytes += file.estimatedTransferBytes;
      } else if (file.stage === "next_segment") {
        nextSegmentTransferBytes += file.estimatedTransferBytes;
      } else {
        highDetailTransferBytes += file.estimatedTransferBytes;
      }
    }

    const firstInteractiveTransferBytes = firstPaintTransferBytes + firstInteractiveOnlyBytes;
    const tier: PlayTransferTier =
      firstInteractiveTransferBytes <= limits.fastTierMaxBytes
        ? "fast"
        : firstInteractiveTransferBytes <= limits.enhancedTierMaxBytes
          ? "enhanced"
          : "heavy";
    const exceedsInstantPlayBudget = tier === "heavy";
    const exceedsEntryTarget = entryTransferBytes > limits.entryTargetBytes;
    const warnings: string[] = [];

    if (exceedsEntryTarget) {
      warnings.push(
        `Entry transfer estimate (${entryTransferBytes} B) exceeds 400 KiB advisory instant-play target (${limits.entryTargetBytes} B); ordinary publishing remains allowed.`,
      );
    }
    if (exceedsInstantPlayBudget) {
      warnings.push(
        `First-interactive transfer estimate (${firstInteractiveTransferBytes} B) exceeds 1.5 MiB enhanced instant-play budget (${limits.enhancedTierMaxBytes} B); flagged as heavy without blocking ordinary publish.`,
      );
    }

    return {
      tier,
      entryTransferBytes,
      firstPaintTransferBytes,
      firstInteractiveTransferBytes,
      nextSegmentTransferBytes,
      highDetailTransferBytes,
      totalRawBytes,
      totalEstimatedTransferBytes,
      exceedsInstantPlayBudget,
      exceedsEntryTarget,
      warnings,
      thresholds: {
        entryTargetBytes: limits.entryTargetBytes,
        fastTierMaxBytes: limits.fastTierMaxBytes,
        enhancedTierMaxBytes: limits.enhancedTierMaxBytes,
      },
    };
  }

  /**
   * Computes the detached SHA-256 digest of a validated PlayManifest using canonical JSON,
   * strictly outside any self-referential hash field inside the manifest itself.
   */
  function computePlayManifestDigest(manifest: PlayManifestOutput): string {
    const validated = PlayManifestOutputSchema.parse(manifest);
    return sha256Hex(canonicalJson(validated));
  }

  function selectPosterFromSealedFiles(
    files: readonly PlayManifestFileEntry[],
    artifactDigest: string,
  ): { readonly digest: string; readonly extension: "jpg" | "webp" | "png" } {
    const imageExt = (p: string): "jpg" | "webp" | "png" | null => {
      const ext = path.posix.extname(p).toLowerCase();
      if (ext === ".webp") return "webp";
      if (ext === ".png") return "png";
      if (ext === ".jpg" || ext === ".jpeg") return "jpg";
      return null;
    };
    const candidates = files
      .map((file) => ({ file, extension: imageExt(file.path) }))
      .filter((item): item is { file: PlayManifestFileEntry; extension: "jpg" | "webp" | "png" } => item.extension !== null);

    const preferred =
      candidates.find((item) => /(?:^|\/)(?:poster|cover|title-backdrop|splash)\.[a-z0-9]+$/i.test(item.file.path)) ??
      candidates.find((item) => /(?:bg|backdrop|title)/i.test(item.file.path)) ??
      candidates[0];
    if (preferred) {
      return { digest: preferred.file.digest, extension: preferred.extension };
    }
    return {
      digest: sha256Hex(`play-poster:${artifactDigest}`),
      extension: "webp",
    };
  }

  /**
   * Builds a validated staged PlayManifest package directly from a real sealed
   * BuiltArtifact on disk, verifying every file digest and byte length.
   */
  async function buildStagedPlayManifest(
    artifact: BuiltArtifact,
    options: PlayManifestBuildOptions & {
      readonly engine: "phaser-2d" | "three-3d";
      readonly runtimeVersion: string;
    },
  ): Promise<PlayManifestPackage> {
    const canonicalOutDir = await realpath(artifact.outDir);
    const brotliQuality = Math.min(11, Math.max(0, Math.round(options.brotliQuality ?? 6)));
    const sealedFiles = artifact.manifest.files;
    if (sealedFiles.length === 0) {
      throw new Error("Cannot build PlayManifest from an empty artifact");
    }
    if (sealedFiles.length > limits.maxFilesPerRelease) {
      throw new Error(
        `Artifact has ${sealedFiles.length} files, exceeding max ${limits.maxFilesPerRelease}`,
      );
    }

    // Read and verify entry HTML first so linked entry assets and viewport hints come from real sealed output.
    const entryRecord = sealedFiles.find((file) => file.path === artifact.manifest.entry);
    if (!entryRecord) {
      throw new Error(`Sealed artifact missing entry file: ${artifact.manifest.entry}`);
    }
    const entryAbsPath = await verifyInsideRootNoSymlink(
      path.join(canonicalOutDir, entryRecord.path),
      canonicalOutDir,
    );
    const entryBytes = await readFile(entryAbsPath);
    if (entryBytes.byteLength !== entryRecord.bytes || sha256Hex(entryBytes) !== entryRecord.sha256Hex) {
      throw new Error(`Sealed entry file failed integrity verification: ${entryRecord.path}`);
    }
    const entryHtmlText = entryBytes.toString("utf8");
    const entryLinkedPaths = extractEntryLinkedAssetPaths(entryHtmlText);

    const manifestFiles: PlayManifestFileEntry[] = [];
    const fileMetrics: PlayFileCompressionMetric[] = [];
    const validPathSet = new Set(sealedFiles.map((file) => file.path));

    for (const sealed of sealedFiles) {
      const safePath = assertSafeRelativePosixPath(sealed.path);
      if (PLAY_PRIVATE_ROOT_RE.test(safePath)) {
        throw new Error(`Private storage root forbidden in PlayManifest file path: ${safePath}`);
      }
      const ext = path.posix.extname(safePath).toLowerCase();
      const allowedMime = PLAY_ALLOWED_EXTENSION_MIME_MAP[ext];
      if (!allowedMime) {
        throw new Error(`Disallowed file extension for PlayManifest: ${safePath}`);
      }
      if (sealed.contentType.trim().toLowerCase() !== allowedMime.toLowerCase()) {
        throw new Error(
          `MIME mismatch for ${safePath}: expected "${allowedMime}", got "${sealed.contentType}"`,
        );
      }

      const absFile = await verifyInsideRootNoSymlink(path.join(canonicalOutDir, safePath), canonicalOutDir);
      const rawBytesBuffer = safePath === entryRecord.path ? entryBytes : await readFile(absFile);
      if (rawBytesBuffer.byteLength !== sealed.bytes) {
        throw new Error(`Sealed file byte length mismatch for ${safePath}: expected ${sealed.bytes}, got ${rawBytesBuffer.byteLength}`);
      }
      const actualDigest = sha256Hex(rawBytesBuffer);
      if (actualDigest !== sealed.sha256Hex) {
        throw new Error(`Sealed file SHA-256 mismatch for ${safePath}`);
      }

      const compressible = PLAY_COMPRESSIBLE_TEXT_EXTENSIONS.has(ext);
      const brotliBytes = compressible
        ? Math.min(
            brotliCompressSync(rawBytesBuffer, {
              params: { [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality },
            }).byteLength,
            sealed.bytes,
          )
        : sealed.bytes;
      const gzipBytes = compressible
        ? Math.min(gzipSync(rawBytesBuffer, { level: 6 }).byteLength, sealed.bytes)
        : sealed.bytes;
      const estimatedTransferBytes = brotliBytes;
      const stage = classifyPlayFileStage(safePath, artifact.manifest.entry, sealed.bytes, {
        entryLinkedPaths,
        ...(options.stageOverrides ? { stageOverrides: options.stageOverrides } : {}),
      });

      const rawAlternatives = options.fileAlternatives?.[safePath];
      let alternatives: string[] | undefined;
      if (rawAlternatives && rawAlternatives.length > 0) {
        alternatives = rawAlternatives.map((alt) => {
          const cleanAlt = assertSafeRelativePosixPath(alt);
          if (cleanAlt === safePath || !validPathSet.has(cleanAlt)) {
            throw new Error(`Invalid file alternative "${alt}" for ${safePath}`);
          }
          return cleanAlt;
        });
      }

      manifestFiles.push({
        path: safePath,
        digest: sealed.sha256Hex,
        bytes: sealed.bytes,
        mime: allowedMime,
        estimatedTransferBytes,
        stage,
        ...(alternatives ? { alternatives } : {}),
      });
      fileMetrics.push({
        path: safePath,
        rawBytes: sealed.bytes,
        brotliBytes,
        gzipBytes,
        estimatedTransferBytes,
        compressible,
      });
    }

    let designConstraints: z.infer<typeof DesignConstraintsSchema> | null = null;
    if (options.designConstraintsPath) {
      // Bundle and package the same declarations without executing project code.
      const file = path.join(path.dirname(options.designConstraintsPath), "src", "voxa-play.json");
      const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (info) {
        if (!info.isFile() || info.size > 8192) throw new Error("Invalid Play declarations");
        const declared = PlayDeclarationsSchema.parse(JSON.parse(await readFile(file, "utf8")));
        options = { ...options, declarations: { ...declared, ...options.declarations } };
      }
      try {
        const st = await lstat(options.designConstraintsPath!);
        if (st.isFile() && !st.isSymbolicLink()) {
          const parsed = DesignConstraintsSchema.safeParse(
            JSON.parse(await readFile(options.designConstraintsPath!, "utf8")),
          );
          if (parsed.success) designConstraints = parsed.data;
        }
      } catch {
        // Optional metadata; omit cleanly if unavailable.
      }
    }

    const budget = evaluatePlayTransferBudget(manifestFiles);
    const detectedViewportMode = detectOrientationFromHtml(entryHtmlText);
    const viewportMode = options.declarations?.viewportMode ?? detectedViewportMode;
    const defaultMinViewport =
      viewportMode === "landscape"
        ? { width: 844, height: 390 }
        : viewportMode === "portrait"
          ? { width: 390, height: 640 }
          : { width: 390, height: 390 };
    const isPhaser = options.engine === "phaser-2d";
    const hasMultiTouch = /(?:virtual-stick|touch-pad|touch-actions|touch-controls)/i.test(entryHtmlText);
    const defaultInputCapabilities: PlayDeclarations["inputCapabilities"] = [
      {
        devices: ["touch"],
        touchPoints: isPhaser ? (hasMultiTouch ? 2 : 1) : 2,
        gestures: isPhaser ? (hasMultiTouch ? ["tap", "drag"] : ["tap"]) : ["tap", "drag"],
      },
      {
        devices: ["keyboard", "pointer"],
        touchPoints: 0,
        gestures: [],
      },
    ];
    const defaultMemoryRisk: "low" | "medium" | "high" =
      budget.totalRawBytes >= 4 * 1024 * 1024
        ? "high"
        : budget.totalRawBytes >= 512 * 1024
          ? "medium"
          : "low";
    const defaultGraphics: PlayDeclarations["graphics"] = {
      backend: isPhaser ? "webgl" : "webgl2",
      memoryRisk: defaultMemoryRisk,
    };
    const defaultExperience: PlayDeclarations["experience"] = {
      start: "Press Start on the title screen",
      coreAction: trimExperienceLabel(designConstraints?.coreLoop, "Control the primary game action"),
      observableResult: trimExperienceLabel(designConstraints?.coreFantasy, "Game state responds visibly to player input"),
      restart: "Restart the same sealed release cleanly",
    };

    const declarations = PlayDeclarationsSchema.parse({
      viewportMode,
      minViewport: options.declarations?.minViewport ?? defaultMinViewport,
      safeArea: options.declarations?.safeArea ?? true,
      fit: options.declarations?.fit ?? "contain",
      inputCapabilities: options.declarations?.inputCapabilities ?? defaultInputCapabilities,
      graphics: options.declarations?.graphics ?? defaultGraphics,
      audio: options.declarations?.audio ?? { required: false, supportsMute: true },
      requiredFeatures: options.declarations?.requiredFeatures ?? [],
      lifecycle: options.declarations?.lifecycle ?? {
        version: VOXA_PLAY_VERSION,
        pause: true,
        resume: true,
        teardown: true,
        timeoutMs: 5000,
      },
      replay: options.declarations?.replay ?? { mode: "cold_restart" },
      experience: options.declarations?.experience ?? defaultExperience,
    });

    if (options.sharedRuntime !== undefined) {
      const parsedShared = PlaySharedRuntimeSchema.parse(options.sharedRuntime);
      if (!validPathSet.has(parsedShared.fallback)) {
        throw new Error(`sharedRuntime.fallback "${parsedShared.fallback}" must exist in sealed files[]`);
      }
    }

    const releaseId = deriveReleaseId({
      ...(options.releaseId !== undefined ? { releaseId: options.releaseId } : {}),
      ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
      artifactDigest: artifact.artifactDigestHex,
    });
    const poster = options.poster ?? selectPosterFromSealedFiles(manifestFiles, artifact.artifactDigestHex);
    const aspectRatio = options.aspectRatio ?? (viewportMode === "portrait" ? 9 / 16 : 16 / 9);
    const remix: PlayManifestRemixConfig = {
      allowed: options.remix?.allowed ?? false,
      editableSnapshot: options.remix?.editableSnapshot ?? false,
      ...(options.remix?.sourceReleaseId !== undefined ? { sourceReleaseId: options.remix.sourceReleaseId } : {}),
      ...(options.remix?.attribution !== undefined ? { attribution: options.remix.attribution } : {}),
    };

    const rawManifest: PlayManifestOutput = {
      schemaVersion: 1,
      releaseId,
      projectId: options.projectId ?? null,
      artifactDigest: artifact.artifactDigestHex,
      entry: artifact.manifest.entry,
      engine: options.engine,
      runtimeVersion: options.runtimeVersion,
      contractVersion: VOXA_PLAY_VERSION,
      ...declarations,
      splash: {
        poster,
        ...(options.recordingDigest !== undefined ? { recordingDigest: options.recordingDigest } : {}),
        aspectRatio,
        focalPoint: options.focalPoint ?? { x: 0.5, y: 0.5 },
        scene: options.scene ?? "title",
        startCondition: options.startCondition ?? "title",
        firstInteractiveBytes: budget.firstInteractiveTransferBytes,
      },
      files: manifestFiles,
      ...(options.sharedRuntime !== undefined ? { sharedRuntime: options.sharedRuntime } : {}),
      remix,
    };

    const manifest = PlayManifestOutputSchema.parse(rawManifest) as PlayManifestOutput;
    const manifestDigest = computePlayManifestDigest(manifest);

    return {
      manifest,
      manifestDigest,
      ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
      budget,
      fileMetrics,
    };
  }

  return { evaluatePlayTransferBudget, computePlayManifestDigest, buildStagedPlayManifest };
}
