import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  CLOUD_LIMITS,
  assessCoverForCloudPublish,
  validateCoverImageBytes,
  type CloudCoverCaptureMode,
  type CloudCoverTarget,
  type CloudDesktopSaveCoverResult,
  type ValidatedCoverImage,
} from "@pressmake/cloud-contract";
import {
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  withExclusiveWorkspaceLock,
} from "@pressmake/core";
import { PressMakeCloudApiError, readProjectCloudCover, writeProjectCloudCover } from "@pressmake/studio-host/main";
import { processProjectCoverPng, writeProjectCoverAtomic } from "./diagnostics.js";

const COVER_DATA_URL_RE = /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=\s]+)$/i;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_COVER_BASE64_CHARS = Math.ceil((CLOUD_LIMITS.maxCoverBytes + 3) / 3) * 4;

export interface DecodedCloudCoverPayload {
  readonly bytes: Buffer;
  readonly validated: ValidatedCoverImage;
  readonly coverDataUrl: string;
}

/**
 * Decodes and strictly validates a base64 PNG/JPEG/WebP Data URL for PressMake Cloud HD 16:9 covers.
 * Rejects SVG, HTML, GIF, MIME/magic mismatches, malformed base64, invalid dimensions, and >2 MiB payloads.
 */
export function decodeAndValidateCloudCoverDataUrl(
  imageDataUrl: string,
): DecodedCloudCoverPayload {
  if (typeof imageDataUrl !== "string") {
    throw new PressMakeCloudApiError(
      "COVER_INVALID",
      "Cover image must be a PNG, JPEG, or WebP base64 Data URL",
    );
  }
  const trimmed = imageDataUrl.trim();
  const match = COVER_DATA_URL_RE.exec(trimmed);
  if (!match) {
    throw new PressMakeCloudApiError(
      "COVER_INVALID",
      "Cover image must be a valid PNG, JPEG, or WebP base64 Data URL (SVG/HTML payloads are rejected)",
    );
  }

  const declaredMime = match[1]!.toLowerCase();
  const cleanBase64 = match[2]!.replace(/\s+/g, "");
  if (!cleanBase64 || cleanBase64.length > MAX_COVER_BASE64_CHARS || !STRICT_BASE64_RE.test(cleanBase64)) {
    throw new PressMakeCloudApiError(
      "COVER_INVALID",
      "Cover image base64 payload is malformed or exceeds maximum 2 MiB size limit",
    );
  }

  const raw = Buffer.from(cleanBase64, "base64");
  const validated = validateCoverImageBytes(
    new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
  );
  if (!validated.ok) {
    throw new PressMakeCloudApiError(validated.error.code, validated.error.message, {
      ...(validated.error.details ? { details: validated.error.details } : {}),
    });
  }

  if (declaredMime !== validated.value.mimeType) {
    throw new PressMakeCloudApiError(
      "COVER_INVALID",
      `Cover image Data URL MIME "${declaredMime}" does not match binary magic header "${validated.value.mimeType}"`,
    );
  }

  return {
    bytes: raw,
    validated: validated.value,
    coverDataUrl: `data:${validated.value.mimeType};base64,${raw.toString("base64")}`,
  };
}

async function tryTranscodeCoverToPngBuffer(raw: Buffer): Promise<Buffer | null> {
  try {
    const electronMod = (await import("electron")) as {
      nativeImage?: {
        createFromBuffer(buffer: Buffer): {
          isEmpty(): boolean;
          toPNG(): Buffer;
        };
      };
    };
    const nativeImage = electronMod?.nativeImage;
    if (!nativeImage || typeof nativeImage.createFromBuffer !== "function") {
      return null;
    }
    const image = nativeImage.createFromBuffer(raw);
    if (!image || image.isEmpty()) {
      return null;
    }
    const png = image.toPNG();
    return png && png.byteLength > 0 ? png : null;
  } catch {
    return null;
  }
}

async function bestEffortSyncProjectHubCoverThumbnail(params: {
  readonly canonicalWorkspaceDir: string;
  readonly decoded: DecodedCloudCoverPayload;
  readonly verifyActiveWorkspace?: () => void;
}): Promise<void> {
  try {
    let pngDataUrl: string | null = null;
    if (params.decoded.validated.mimeType === "image/png") {
      pngDataUrl = params.decoded.coverDataUrl;
    } else {
      const pngBuf = await tryTranscodeCoverToPngBuffer(params.decoded.bytes);
      if (pngBuf) {
        pngDataUrl = `data:image/png;base64,${pngBuf.toString("base64")}`;
      }
    }
    if (!pngDataUrl) return;
    const processed = processProjectCoverPng(pngDataUrl);
    params.verifyActiveWorkspace?.();
    await writeProjectCoverAtomic(params.canonicalWorkspaceDir, processed.pngBuffer);
  } catch {
    // Best-effort thumbnail sync MUST NEVER fail or block saving `.pressmake/cloud-cover.<ext>`
  }
}

export interface SaveProjectCloudCoverAtomicParams {
  readonly workspaceDir: string;
  readonly imageDataUrl: string;
  readonly target?: CloudCoverTarget;
  readonly automatic?: boolean;
  readonly captureMode?: CloudCoverCaptureMode;
  readonly driveHelperPath?: string;
  readonly verifyActiveWorkspace?: () => void;
}

/**
 * Validates and atomically writes an HD 16:9 cloud cover to `.pressmake/cloud-cover.<ext>`,
 * cleans up any stale sibling `.pressmake/cloud-cover.*` extensions, and best-effort updates
 * `.pressmake/cover.png` for the local project hub.
 */
export async function saveProjectCloudCoverAtomic(
  params: SaveProjectCloudCoverAtomicParams,
): Promise<CloudDesktopSaveCoverResult> {
  const decoded = decodeAndValidateCloudCoverDataUrl(params.imageDataUrl);
  const captureMode: CloudCoverCaptureMode = params.captureMode ?? "stage_fallback";
  if (params.captureMode && captureMode !== "custom_upload" && !assessCoverForCloudPublish(decoded.validated).isWidescreen16x9) {
    throw new PressMakeCloudApiError("COVER_INVALID", "Captured cloud covers must have a 16:9 aspect ratio");
  }

  const requestedWorkspace = await assertLocalNonNetworkRootAsync(
    params.workspaceDir,
    params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : undefined,
  );
  await assertNoSymlinkPath(requestedWorkspace, { leaf: "directory" });
  const canonicalWorkspaceDir = await realpath(requestedWorkspace);
  const locks = path.join(canonicalWorkspaceDir, ".pressmake", "cas", "locks");
  await assertNoSymlinkPath(locks, { leaf: "directory", allowMissing: true });
  const coverSha256Hex = await withExclusiveWorkspaceLock(locks, canonicalWorkspaceDir, async () => {
    params.verifyActiveWorkspace?.();
    const source = captureMode === "custom_upload" ? "upload" : params.automatic ? "stage_auto" : "stage_manual";
    if (source === "stage_auto") {
      const current = await readProjectCloudCover(canonicalWorkspaceDir);
      if (current && (current.meta.source === "upload" ||
          current.meta.artifactDigestHex === params.target?.artifactDigestHex)) {
        throw new PressMakeCloudApiError("COVER_INVALID", "Cover changed during capture");
      }
    }
    return writeProjectCloudCover(canonicalWorkspaceDir, decoded.bytes, decoded.validated.extension, {
      source, revision: params.target?.revision ?? null, artifactDigestHex: params.target?.artifactDigestHex ?? null,
    }, params.verifyActiveWorkspace);
  });
  await bestEffortSyncProjectHubCoverThumbnail({
    canonicalWorkspaceDir,
    decoded,
    ...(params.verifyActiveWorkspace ? { verifyActiveWorkspace: params.verifyActiveWorkspace } : {}),
  });
  return {
    ok: true,
    coverSha256Hex,
    mimeType: decoded.validated.mimeType,
    extension: decoded.validated.extension,
    width: decoded.validated.width,
    height: decoded.validated.height,
    bytes: decoded.validated.bytes,
    captureMode,
    coverDataUrl: decoded.coverDataUrl,
  };
}
