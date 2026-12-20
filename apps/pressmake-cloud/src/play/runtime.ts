import {
  CLOUD_LIMITS, inferAllowedCloudContentType, validateSafeRelativeArtifactPath,
} from "@pressmake/cloud-contract";
import { bytesToHex, sha256Hex, timingSafeEqualText } from "../auth/pkce.js";
import type { FeatureRequest, FeatureServices } from "../feature-routes.js";
import { sign } from "./authority.js";

function mime(path: string) {
  const type = inferAllowedCloudContentType(path);
  return validateSafeRelativeArtifactPath(path).ok && /\.(?:m?js|wasm)$/.test(path) && type.ok
    ? type.value.contentType : null;
}

// Platform provisioning only. No HTTP route accepts bytes or signs an upload.
export async function provisionRuntime(ctx: Pick<FeatureServices, "objects" | "config">, path: string, body: Uint8Array) {
  const contentType = mime(path);
  if (!contentType || !body.byteLength || body.byteLength > CLOUD_LIMITS.maxSingleFileBytes) {
    throw new Error("Invalid shared runtime");
  }
  const digest = await sha256Hex(body);
  const signature = await sign(ctx.config.hashPepper, "runtime", [digest, path, contentType, body.byteLength]);
  const stored = await ctx.objects.put("platform/runtime/" + digest + "/" + path, body, {
    sha256: digest, customMetadata: { signature }, httpMetadata: { contentType },
    onlyIf: new Headers({ "if-none-match": "*" }),
  });
  if (!stored) throw new Error("Shared runtime already exists");
  return "/_runtime/" + digest + "/" + path;
}

export async function runtime(ctx: FeatureRequest): Promise<Response> {
  const reject = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  const match = /^\/_runtime\/([a-f0-9]{64})\/(.+)$/.exec(ctx.url.pathname);
  if (!match || ctx.url.search || ctx.config.runtimeDomain !== ctx.url.hostname) return reject();
  const [, digest, path] = match;
  const contentType = mime(path!);
  if (!contentType) return reject();
  const key = "platform/runtime/" + digest + "/" + path;
  const etag = `"sha256-${digest}"`;
  const unchanged = ctx.request.headers.get("if-none-match") === etag;
  const metadataOnly = unchanged || ctx.request.method === "HEAD";
  const object = metadataOnly ? await ctx.objects.head(key) : await ctx.objects.get(key);
  const body = object && "body" in object ? object.body as ReadableStream<Uint8Array> : null;
  if (!object?.checksums?.sha256 || bytesToHex(new Uint8Array(object.checksums.sha256)) !== digest
    || object.httpMetadata?.contentEncoding || !object.customMetadata?.signature ||
    !timingSafeEqualText(object.customMetadata.signature,
      await sign(ctx.config.hashPepper, "runtime", [digest, path, contentType, object.size]))) {
    await body?.cancel().catch(() => {});
    return reject();
  }
  return new Response(body, {
    status: unchanged ? 304 : 200,
    headers: {
      etag, "content-type": contentType, "content-length": String(object.size),
      "cache-control": `public, max-age=${CLOUD_LIMITS.immutableAssetCacheMaxAgeSeconds}, immutable`,
      "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    },
  });
}
