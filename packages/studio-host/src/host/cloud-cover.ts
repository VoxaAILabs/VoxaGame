import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  CLOUD_COVER_CAPTURE_SPEC, CLOUD_LIMITS, validateCoverImageBytes, validateSafeRelativeArtifactPath,
  type CloudDesktopCoverPreview, type CloudDesktopResolveCoverRequest,
} from "@pressmake/cloud-contract";
import {
  assertNoSymlinkPath, encodeCoverWebp, MAX_IMAGE_BYTES, readRegularFileBounded, withExclusiveWorkspaceLock,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { readProjectCloudCover, writeProjectCloudCover } from "../cloud-cover-files.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

type Revision = { revision: number; artifactDigestHex: string; sourceRev: string };
type Verified = Awaited<ReturnType<OpenProjectSession["store"]["verifySealedArtifact"]>>;
type Poster = { path: string; bytes: number; sha256Hex: string; filesDir: string };
type Cover = Awaited<ReturnType<typeof readProjectCloudCover>>;

const raster = /\.(?:webp|png|jpe?g)$/i;
const posterSlot = /^(?:title[-_ ]?(?:backdrop|poster)|poster)$/i;
const rasterExtensions = ["webp", "png", "jpg", "jpeg"] as const;
const canonicalBasenames = [
  "assets/title-backdrop",
  "assets/images/cover",
  "assets/cover",
  "assets/images/poster",
  "assets/poster",
] as const;
const canonical = canonicalBasenames.flatMap(base => rasterExtensions.map(ext => `${base}.${ext}`));
const MAX_SEALED_HTML_BYTES = 2 * 1024 * 1024;
const PROTOCOL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const META_TAG_RE = /<meta\b([^>]{1,2048})>/gi;
const HTML_ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function stripHtmlComments(html: string): string {
  let out = "";
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf("<!--", cursor);
    if (start < 0) {
      out += html.slice(cursor);
      break;
    }
    out += html.slice(cursor, start);
    const end = html.indexOf("-->", start + 4);
    if (end < 0) break;
    cursor = end + 3;
  }
  return out;
}

function extractMetaImageCandidates(html: string): string[] {
  const cleaned = stripHtmlComments(html);
  const ogImages: string[] = [];
  const twitterImages: string[] = [];
  META_TAG_RE.lastIndex = 0;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = META_TAG_RE.exec(cleaned)) !== null) {
    const attrsRaw = tagMatch[1] ?? "";
    let propertyValue = "";
    let nameValue = "";
    let contentValue = "";
    HTML_ATTR_RE.lastIndex = 0;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = HTML_ATTR_RE.exec(attrsRaw)) !== null) {
      const attrName = (attrMatch[1] ?? "").toLowerCase();
      const attrValue = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
      if (attrName === "property") propertyValue = attrValue.trim().toLowerCase();
      else if (attrName === "name") nameValue = attrValue.trim().toLowerCase();
      else if (attrName === "content") contentValue = attrValue;
    }
    if (!contentValue) continue;
    if (propertyValue === "og:image") ogImages.push(contentValue);
    else if (nameValue === "twitter:image") twitterImages.push(contentValue);
  }
  return [...ogImages, ...twitterImages];
}

function normalizeSafePosterCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || PROTOCOL_SCHEME_RE.test(trimmed)) return null;
  if (trimmed.startsWith("//") || trimmed.startsWith("/") || trimmed.includes("\\")) return null;
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("%")) return null;
  const relative = trimmed.replace(/^\.\//, "");
  if (!relative || relative.split("/").some(seg => seg === "." || seg === "..")) return null;
  if (!raster.test(relative) || !validateSafeRelativeArtifactPath(relative).ok) return null;
  return relative;
}

function declaredPaths(raw: string | null): string[] {
  if (!raw) return [];
  let manifest: unknown;
  try { manifest = JSON.parse(raw); } catch { return []; }
  const paths: string[] = [];
  const visit = (value: unknown, key: string, depth: number) => {
    if (depth > 4 || !value) return;
    if (typeof value === "string" && posterSlot.test(key)) paths.push(value);
    if (typeof value !== "object") return;
    const entry = value as Record<string, unknown>;
    if ([key, entry.slotId, entry.slot, entry.role, entry.kind, entry.id]
      .some(tag => typeof tag === "string" && posterSlot.test(tag))) {
      const file = entry.adoptedPath ?? entry.path;
      if (typeof file === "string") paths.push(file);
    }
    for (const [name, child] of Object.entries(entry)) visit(child, name, depth + 1);
  };
  visit(manifest, "", 0);
  return paths;
}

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
  let poster = matchCandidate([...declaredPaths(source), ...canonical]);
  if (!poster) {
    const htmlFile =
      files.get("index.html") ??
      (artifact.manifest.entry.toLowerCase().endsWith(".html")
        ? files.get(artifact.manifest.entry)
        : undefined);
    if (htmlFile && htmlFile.bytes > 0 && htmlFile.bytes <= MAX_SEALED_HTML_BYTES) {
      const htmlPath = await checkedSealedPath(artifact.filesDir, htmlFile.path);
      const htmlBytes = await readRegularFileBounded(htmlPath, MAX_SEALED_HTML_BYTES, signal);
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
