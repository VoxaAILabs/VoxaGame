import { isScannableTextPath, scanTextForSecrets } from "@pressmake/cloud-contract";
import { decodePngRgba, encodePngRgba } from "@pressmake/core";
import { canonicalJson, type PlatformConfig, type PlatformImage, type PlatformIssue } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { PlatformAdapterInput, PlatformFiles } from "./adapter.js";
import { checkedPaths, PlatformError } from "./verified-entries.js";

const localPath = /file:\/\/[^\s"'`]|(?:^|[\s"'=(])(?:[A-Za-z]:[\\/]|\/(?:Users|home|private|var|tmp|Volumes|opt|root)\/)/i;
const credentials = /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|app[_-]?secret|password|private[_-]?key|auth[_-]?token|token|secret)["']?\s*[:=]\s*(?:["'][^\s"']+|[A-Za-z0-9_.~+/-]{16,})|Bearer\s+[A-Za-z0-9_.~+/-]{12,}|https?:\/\/[^\s/]+:[^\s/]+@/i;

function scanText(text: string, name: string) {
  if (text.includes("\0") || scanTextForSecrets(text, name).length || localPath.test(text) ||
      credentials.test(text) || /(?:\/\/|\/\*)[#@]\s*sourceMappingURL\s*=/.test(text)) {
    throw new PlatformError("SECURITY_ERROR");
  }
}

export function scanPlatformFiles(files: PlatformFiles, signal: AbortSignal) {
  for (const path of checkedPaths(files.keys())) {
    signal.throwIfAborted();
    const data = files.get(path)!;
    if (!Buffer.isBuffer(data)) throw new PlatformError("SECURITY_ERROR");
    const required = isScannableTextPath(path) || /\.(?:cjs|xml|csv|md|ya?ml|ini|ts|webmanifest)$/i.test(path);
    if (!required && data.subarray(0, 8192).includes(0)) continue;
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); }
    catch {
      if (required) throw new PlatformError("SECURITY_ERROR");
      continue;
    }
    scanText(text, path);
  }
}

export function scanPlatformConfig(config: PlatformConfig) {
  const { icon, cover, screens, ...metadata } = config;
  scanText(canonicalJson(metadata), "metadata.json");
  for (const value of Object.values(metadata)) if (typeof value === "string") scanText(value, "metadata.txt");
}

function cleanPng(image: PlatformImage, revision: number, square: boolean) {
  const source = Buffer.from(image.pngBase64, "base64");
  if (image.revision !== revision || sha256Hex(source) !== image.sha256Hex) throw new PlatformError("STALE_TARGET");
  try {
    if (source.toString("base64") !== image.pngBase64 || source.readUInt32BE(16) > 4096 ||
        source.readUInt32BE(20) > 4096) throw new Error();
    const decoded = decodePngRgba(source);
    if (square && decoded.width !== decoded.height) throw new Error();
    // Re-encode only pixels, discarding EXIF, text, location and other ancillary chunks.
    const clean = encodePngRgba(decoded);
    const check = decodePngRgba(clean);
    if (check.width !== decoded.width || check.height !== decoded.height ||
        !Buffer.from(check.rgba).equals(decoded.rgba)) throw new Error();
    return clean;
  } catch { throw new PlatformError("SECURITY_ERROR"); }
}

export function storeImages(input: PlatformAdapterInput) {
  const { icon, cover, screens = [] } = input.config;
  const files = new Map<string, Buffer>();
  const sources: Array<{ path: string; sha256: string; revision: number; rightsConfirmed: boolean }> = [];
  const add = (path: string, image: PlatformImage) => {
    input.signal.throwIfAborted();
    files.set(path, cleanPng(image, input.revision, path === "store/icon.png"));
    sources.push({ path, sha256: image.sha256Hex, revision: image.revision, rightsConfirmed: image.rightsConfirmed });
  };
  if (icon) add("store/icon.png", icon);
  if (cover) add("store/cover.png", cover);
  screens.forEach((image, i) => add("store/screens/" + String(i + 1).padStart(2, "0") + ".png", image));
  return { files, sources };
}

export function tapTapChecks(input: PlatformAdapterInput): PlatformIssue[] {
  const issues: PlatformIssue[] = [];
  const warn = (code: string) => issues.push({ code, severity: "warning", blocks: ["submit"], fixKey: "platform." + code });
  const c = input.config;
  if (!c.icon) warn("ICON_MISSING");
  if (!c.cover) warn("COVER_MISSING");
  if (!c.screens?.length) warn("SCREENSHOTS_MISSING");
  if (!c.rightsConfirmed || [c.icon, c.cover, ...(c.screens ?? [])].some(img => img && !img.rightsConfirmed)) warn("CHECK_RIGHTS");
  if (!c.privacyConfirmed) warn("CHECK_PRIVACY");
  if (!c.orientation) warn("CHECK_ORIENTATION");
  for (const code of ["CHECK_TOUCH", "CHECK_SAFE_AREA", "CHECK_AUDIO_RESUME", "CHECK_H5_LIMITS", "CHECK_STORE_CONTENT"]) warn(code);
  return issues;
}
