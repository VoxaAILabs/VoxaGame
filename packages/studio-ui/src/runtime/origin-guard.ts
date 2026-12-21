import {
  isStudioPreviewOrigin,
  type CloudOriginConfigInput,
  type StudioPreviewOriginPolicy,
} from "@pressmake/cloud-contract";

export type PreviewOriginKind = "desktop_local" | "cloud_private_preview";

export type StrictPreviewOriginResult =
  | { readonly ok: true; readonly origin: string; readonly kind: PreviewOriginKind }
  | { readonly ok: false; readonly reason: string };

export interface StrictPreviewOriginOptions extends StudioPreviewOriginPolicy {
  readonly mountIdentity?: { readonly mountId: string; readonly generation: number; readonly buildId?: string };
  readonly allowDesktopLocal?: boolean;
  readonly allowCloudPrivatePreview?: boolean;
  readonly originConfig?: CloudOriginConfigInput;
}

const PUBLIC_PLAY_HOST_RE = /^g-[a-z0-9]{12,32}\.[a-z0-9.-]+$/;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

function parseExactOriginUrl(rawOrigin: string): URL | null {
  if (typeof rawOrigin !== "string") return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed !== rawOrigin || trimmed === "*" || trimmed === "null") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
  if (parsed.origin !== trimmed) return null;
  return parsed;
}

export function isPublicPlayOrigin(rawOrigin: string): boolean {
  const parsed = parseExactOriginUrl(rawOrigin);
  if (!parsed) return false;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  return PUBLIC_PLAY_HOST_RE.test(parsed.hostname.toLowerCase());
}

export function isLocalDesktopPreviewOrigin(rawOrigin: string): boolean {
  const parsed = parseExactOriginUrl(rawOrigin);
  if (!parsed) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return isLoopbackHost(parsed.hostname);
}

export function isPrivateCloudPreviewOrigin(
  rawOrigin: string,
  originConfig?: CloudOriginConfigInput,
  options?: StudioPreviewOriginPolicy,
): boolean {
  return parseExactOriginUrl(rawOrigin) !== null && isStudioPreviewOrigin(rawOrigin, originConfig, options);
}

export function parseStrictPreviewTargetOrigin(
  rawOrigin: string,
  options?: StrictPreviewOriginOptions,
): StrictPreviewOriginResult {
  const allowDesktopLocal = options?.allowDesktopLocal ?? true;
  const allowCloudPrivatePreview = options?.allowCloudPrivatePreview ?? true;
  const parsed = parseExactOriginUrl(rawOrigin);
  if (!parsed) {
    return { ok: false, reason: "Origin must be an exact scheme://host[:port] without path, wildcard, or credentials" };
  }
  if (isPublicPlayOrigin(parsed.origin)) {
    return { ok: false, reason: "Public play origins are forbidden for studio bridge or diagnostic hooks" };
  }
  if (allowDesktopLocal && isLocalDesktopPreviewOrigin(parsed.origin)) {
    return { ok: true, origin: parsed.origin, kind: "desktop_local" };
  }
  if (allowCloudPrivatePreview && isPrivateCloudPreviewOrigin(parsed.origin, options?.originConfig, options)) {
    return { ok: true, origin: parsed.origin, kind: "cloud_private_preview" };
  }
  return { ok: false, reason: "Origin is neither an allowed local desktop preview nor an isolated private cloud preview" };
}

export function extractOriginFromPreviewUrl(
  previewUrl: string,
  options?: StrictPreviewOriginOptions,
): StrictPreviewOriginResult {
  if (typeof previewUrl !== "string" || !previewUrl.trim()) {
    return { ok: false, reason: "Preview URL is empty" };
  }
  let parsed: URL;
  try {
    parsed = new URL(previewUrl);
  } catch {
    return { ok: false, reason: "Preview URL is malformed" };
  }
  if (parsed.username || parsed.password || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return { ok: false, reason: "Preview URLs require HTTP or HTTPS without credentials" };
  }
  const result = parseStrictPreviewTargetOrigin(parsed.origin, options);
  if (result.ok && result.kind === "cloud_private_preview") {
    const match = /^\/(mount_[\w-]+)\/([1-9]\d*)\/[\w-]{43}\/index\.html$/.exec(parsed.pathname);
    const identity = options?.mountIdentity;
    // Legacy adapters can name a build on a bare index. No grant path
    // accepts a query, and the private control channel requires a grant path.
    const legacy = parsed.pathname === "/index.html" && previewUrl === parsed.origin + parsed.pathname + parsed.search &&
      (!parsed.search || (/^\?build=[a-zA-Z0-9][\w-]{0,127}$/.test(parsed.search) &&
        (!identity || parsed.searchParams.get("build") === identity.buildId)));
    if (parsed.href !== previewUrl || (!legacy && (!match || previewUrl !== parsed.origin + parsed.pathname ||
        !Number.isSafeInteger(Number(match[2])) ||
        (identity && (identity.mountId !== match[1] || identity.generation !== Number(match[2])))))) {
      return {ok: false, reason: "Invalid private preview path"};
    }
  }
  return result;
}
