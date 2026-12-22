import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  CLOUD_COVER_CAPTURE_SPEC, CLOUD_LIMITS, validateCoverImageBytes,
  type CloudDesktopCoverPreview, type CloudDesktopResolveCoverRequest,
} from "@pressmake/cloud-contract";
import {
  assertNoSymlinkPath, encodeCoverWebp, MAX_IMAGE_BYTES, readRegularFileBounded, withExclusiveWorkspaceLock,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { readProjectCloudCover, writeProjectCloudCover } from "../cloud-cover-files.js";
import {
  CANONICAL_COVER_PATHS,
  MAX_COVER_HTML_BYTES,
  extractDeclaredPosterPaths,
  extractMetaImageCandidates,
  normalizeSafePosterCandidate,
} from "../cover-discovery.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

type Revision = { revision: number; artifactDigestHex: string; sourceRev: string };
type Verified = Awaited<ReturnType<OpenProjectSession["store"]["verifySealedArtifact"]>>;
type Poster = { path: string; bytes: number; sha256Hex: string; filesDir: string };
type Cover = Awaited<ReturnType<typeof readProjectCloudCover>>;

// An open session may reuse the last verified descriptor. Publish always supplies a fresh
// verification. Source identity matters even when two builds produced identical files.
const lastPoster = new WeakMap<OpenProjectSession, { key: string; poster: Poster | null }>();

async function sealedPoster(ctx: OpenProjectSession, rev: Revision, signal: AbortSignal, verified?: Verified) {
  const key = `${rev.sourceRev}:${rev.artifactDigestHex}`;
  const hit = lastPoster.get(ctx);
  if (!verified && hit?.key === key) return hit.poster;
  // Avoid streaming unrelated meshes and audio when opening the modal. The selected image
  // is hash-checked before decoding, and publish still verifies every file in the seal.
  const [artifact, source] = await Promise.all([
    verified ?? ctx.store.readSealedArtifactManifest(rev.artifactDigestHex, signal),
    ctx.store.readSourceFile(rev.sourceRev, "src/assets.manifest.json"),
  ]);
  const files = new Map(artifact.manifest.files.map(file => [file.path, file]));
  const matchCandidate = (candidates: readonly string[]): Poster | null => {
    for (const candidate of candidates) {
      const relative = normalizeSafePosterCandidate(candidate);
      if (!relative) continue;
      const file = files.get(relative);
      if (file) return { ...file, filesDir: artifact.filesDir };
    }
    return null;
  };
  let poster = matchCandidate([...extractDeclaredPosterPaths(source), ...CANONICAL_COVER_PATHS]);
  if (!poster) {
    const htmlFile =
      files.get("index.html") ??
      (artifact.manifest.entry.toLowerCase().endsWith(".html")
        ? files.get(artifact.manifest.entry)
        : undefined);
    if (htmlFile && htmlFile.bytes > 0 && htmlFile.bytes <= MAX_COVER_HTML_BYTES) {
      const htmlPath = await checkedSealedPath(artifact.filesDir, htmlFile.path);
      const htmlBytes = await readRegularFileBounded(htmlPath, MAX_COVER_HTML_BYTES, signal);
      if (htmlBytes.length === htmlFile.bytes && sha256Hex(htmlBytes) === htmlFile.sha256Hex) {
        poster = matchCandidate(extractMetaImageCandidates(htmlBytes.toString("utf8")));
      }
    }
  }
  lastPoster.set(ctx, { key, poster });
  return poster;
}

async function checkedSealedPath(filesDir: string, relPath: string) {
  const file = path.join(filesDir, relPath);
  await assertNoSymlinkPath(file, { leaf: "file" });
  const relative = path.relative(await realpath(filesDir), await realpath(file)).split(path.sep).join("/");
  if (relative !== relPath) throw new Error("[PATH_UNSAFE] Sealed file escaped the sealed revision");
  return file;
}

async function checkedPosterPath(poster: Poster) {
  const file = path.join(poster.filesDir, poster.path);
  await assertNoSymlinkPath(file, { leaf: "file" });
  const relative = path.relative(await realpath(poster.filesDir), await realpath(file)).split(path.sep).join("/");
  if (relative !== poster.path) throw new Error("[PATH_UNSAFE] Poster escaped the sealed revision");
  return file;
}

function matches(cover: Cover, rev: Revision, poster: Poster | null, useGamePoster: boolean) {
  if (!cover) return false;
  const meta = cover.meta;
  if (!useGamePoster && meta.source === "upload") return true;
  if (meta.artifactDigestHex !== rev.artifactDigestHex) return false;
  if (!useGamePoster && meta.source === "stage_manual") return true;
  if (!poster) return !useGamePoster && meta.source === "stage_auto";
  return meta.source === "poster" && meta.posterSha256Hex === poster.sha256Hex &&
    meta.posterPath === poster.path && cover.image.extension === "webp" &&
    cover.image.width === CLOUD_COVER_CAPTURE_SPEC.targetWidth && cover.image.height === CLOUD_COVER_CAPTURE_SPEC.targetHeight;
}

/** Resolve for both modal and upload. Only the renderer can capture a mounted stage. */
export async function synchronizeCloudCover(
  ctx: OpenProjectSession,
  rev: Revision,
  signal: AbortSignal,
  options: { verified?: Verified; useGamePoster?: boolean } = {},
) {
  const workspace = ctx.canonicalWorkspaceDir;
  const [poster, cached] = await Promise.all([
    sealedPoster(ctx, rev, signal, options.verified),
    readProjectCloudCover(workspace),
  ]);
  const useGamePoster = options.useGamePoster === true;
  const file = poster ? await checkedPosterPath(poster) : null;
  if (useGamePoster && !poster) throw new Error("[COVER_INVALID] No game poster for this version");
  const resolve = async (current: Cover) => {
    signal.throwIfAborted();
    if (matches(current, rev, poster, useGamePoster)) return current;
    if (!poster || !file) return null;
    const bytes = await readRegularFileBounded(file, MAX_IMAGE_BYTES, signal);
    if (bytes.length !== poster.bytes || sha256Hex(bytes) !== poster.sha256Hex) {
      throw new Error("[COVER_INVALID] Sealed poster changed");
    }
    const { targetWidth, targetHeight } = CLOUD_COVER_CAPTURE_SPEC;
    let webp: Buffer;
    try {
      webp = await encodeCoverWebp(bytes, targetWidth, targetHeight, CLOUD_LIMITS.maxCoverBytes);
      const image = validateCoverImageBytes(webp);
      if (!image.ok || image.value.mimeType !== "image/webp" ||
          image.value.width !== targetWidth || image.value.height !== targetHeight) throw new Error();
    } catch {
      if (useGamePoster) throw new Error("[COVER_INVALID] Unable to use this game poster");
      if (current?.meta.source === "stage_auto" && current.meta.artifactDigestHex === rev.artifactDigestHex) return current;
      return null;
    }
    await writeProjectCloudCover(workspace, webp, "webp", {
      source: "poster", revision: rev.revision, artifactDigestHex: rev.artifactDigestHex,
      posterPath: poster.path, posterSha256Hex: poster.sha256Hex,
    }, () => signal.throwIfAborted());
    return readProjectCloudCover(workspace);
  };
  // Publish already holds the workspace lock. Modal cache hits need no write transaction.
  const cover = options.verified || !poster || matches(cached, rev, poster, useGamePoster)
    ? await resolve(cached)
    : await withExclusiveWorkspaceLock(ctx.store.locksDir, workspace,
        async () => resolve(await readProjectCloudCover(workspace)), { signal });
  return { cover, hasPoster: Boolean(poster) };
}

const activePreviews = new WeakMap<OpenProjectSession, AbortController>();
const lastPreview = new WeakMap<OpenProjectSession, CloudDesktopCoverPreview>();

export async function resolveCloudCoverOp(
  host: StudioHostOpsContext,
  req: CloudDesktopResolveCoverRequest,
): Promise<CloudDesktopCoverPreview | null> {
  const ctx = host.requireProject();
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const rev = ctx.ledger.getRevision(req.projectId, req.revision);
  if (!rev || rev.artifactDigestHex !== req.artifactDigestHex || ctx.needsRepair || ctx.busyByOtherProcess) {
    throw new Error("[ARTIFACT_DIGEST_MISMATCH] Cover target changed");
  }
  return host.trackMaintenanceOp(ctx, async controller => {
    // A slow previous selection must not replace a newer revision's cover on disk.
    activePreviews.get(ctx)?.abort();
    activePreviews.set(ctx, controller);
    const { signal } = controller;
    const { cover, hasPoster } = await synchronizeCloudCover(ctx, rev, signal, { useGamePoster: req.useGamePoster === true });
    host.assertNotClosing(ctx);
    signal.throwIfAborted();
    if (!cover) return null;
    // Avoid allocating another multi-megabyte string on every modal reopen. The disk
    // snapshot was rechecked above, so a replacement never inherits the cached URL.
    const previous = lastPreview.get(ctx);
    const preview = {
      source: cover.meta.source, hasPoster, coverSha256Hex: cover.sha,
      coverDataUrl: previous?.coverSha256Hex === cover.sha
        ? previous.coverDataUrl
        : `data:${cover.image.mimeType};base64,${cover.bytes.toString("base64")}`,
    };
    lastPreview.set(ctx, preview);
    return preview;
  });
}
