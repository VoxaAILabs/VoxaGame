import { validateSafeRelativeArtifactPath } from "@pressmake/cloud-contract";
import type { CloudCoverMetadata } from "./cloud-cover-files.js";

const RASTER_PATH_RE = /\.(?:webp|png|jpe?g)$/i;
const TITLE_BACKDROP_PATH_RE = /^assets\/title-backdrop\.(?:webp|png|jpe?g)$/i;
const PROTOCOL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const META_TAG_RE = /<meta\b([^>]{1,2048})>/gi;
const HTML_ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

export const POSTER_MANIFEST_SLOT_RE = /^(?:title[-_ ]?(?:backdrop|poster)|poster)$/i;
export const CANONICAL_COVER_RASTER_EXTENSIONS = ["webp", "png", "jpg", "jpeg"] as const;
export const CANONICAL_COVER_BASENAMES = [
  "assets/title-backdrop",
  "assets/images/cover",
  "assets/cover",
  "assets/images/poster",
  "assets/poster",
] as const;
export const CANONICAL_COVER_PATHS: readonly string[] = CANONICAL_COVER_BASENAMES.flatMap((base) =>
  CANONICAL_COVER_RASTER_EXTENSIONS.map((ext) => `${base}.${ext}`),
);
export const MAX_COVER_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_ASSETS_MANIFEST_BYTES = 512 * 1024;

export function stripHtmlComments(html: string): string {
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

export function extractMetaImageCandidates(html: string): string[] {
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

export function normalizeSafePosterCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || PROTOCOL_SCHEME_RE.test(trimmed)) return null;
  if (trimmed.startsWith("//") || trimmed.startsWith("/") || trimmed.includes("\\")) return null;
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("%")) return null;
  const relative = trimmed.replace(/^\.\//, "");
  if (!relative || relative.split("/").some((seg) => seg === "." || seg === "..")) return null;
  if (!RASTER_PATH_RE.test(relative) || !validateSafeRelativeArtifactPath(relative).ok) return null;
  return relative;
}

export function extractDeclaredPosterPaths(rawManifestJson: string | null): string[] {
  if (!rawManifestJson) return [];
  let manifest: unknown;
  try {
    manifest = JSON.parse(rawManifestJson);
  } catch {
    return [];
  }
  const paths: string[] = [];
  const visit = (value: unknown, key: string, depth: number) => {
    if (depth > 4 || !value) return;
    if (typeof value === "string" && POSTER_MANIFEST_SLOT_RE.test(key)) paths.push(value);
    if (typeof value !== "object") return;
    const entry = value as Record<string, unknown>;
    if (
      [key, entry.slotId, entry.slot, entry.role, entry.kind, entry.id].some(
        (tag) => typeof tag === "string" && POSTER_MANIFEST_SLOT_RE.test(tag),
      )
    ) {
      const file = entry.adoptedPath ?? entry.path;
      if (typeof file === "string") paths.push(file);
    }
    for (const [name, child] of Object.entries(entry)) visit(child, name, depth + 1);
  };
  visit(manifest, "", 0);
  return paths;
}

export function isCanonicalTitleBackdropPath(relativePosixPath: string): boolean {
  return TITLE_BACKDROP_PATH_RE.test(relativePosixPath);
}

export type CloudCoverFreshness = "authoritative" | "fresh" | "fresh_stage_auto" | "stale";

export interface CloudCoverRevisionTarget {
  readonly hasLedger: boolean;
  readonly previewRev: number | null;
  readonly artifactDigestHex?: string | null;
}

/**
 * Classifies `.pressmake/cloud-cover.meta.json` freshness against the project's active revision,
 * staying consistent with `synchronizeCloudCover` (`upload` persists across revisions; `stage_auto`,
 * `stage_manual`, and `poster` are revision/digest scoped; `stage_auto` yields to a game poster).
 */
export function classifyCloudCoverMetadata(
  meta: CloudCoverMetadata,
  target: CloudCoverRevisionTarget,
): CloudCoverFreshness {
  if (meta.source === "upload") return "authoritative";
  if (!target.hasLedger) {
    return meta.source === "stage_auto" ? "fresh_stage_auto" : "fresh";
  }
  if (target.previewRev === null) {
    const matchesDraft = meta.revision === null && meta.artifactDigestHex === null;
    if (!matchesDraft) return "stale";
    return meta.source === "stage_auto" ? "fresh_stage_auto" : "fresh";
  }
  if (meta.revision !== target.previewRev) return "stale";
  const expectedDigest = target.artifactDigestHex?.trim().toLowerCase();
  if (expectedDigest && meta.artifactDigestHex?.toLowerCase() !== expectedDigest) return "stale";
  return meta.source === "stage_auto" ? "fresh_stage_auto" : "fresh";
}
