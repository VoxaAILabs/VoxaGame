import { configuredAudioLoopbackOrigin, requestProviderHttp, validateAudioUrl } from "./audio-network.js";
import { normalizeMediaProviderBaseUrl } from "./media-network.js";
import { BUILTIN_PROVIDER_DNS_HOSTS } from "./provider-dns.js";

// Only credential-free asset GETs can leave the desktop-configured API origin.
// These are exact download origins, not the broader DNS recovery allowlist.
const DOWNLOAD_ORIGINS = new Set([
  "https://fal.media", "https://v3.fal.media", "https://v3b.fal.media",
  "https://storage.googleapis.com", "https://oaidalleapiprodscus.blob.core.windows.net",
]);
const MAX_RESPONSE = 48 * 1024 * 1024;

/** For trusted desktop adapters only. Reapply the guarded socket lookup even
 * for protocols that normally use fetch directly. No automatic redirects. */
export function createProviderBridgeFetch(baseUrl: string): typeof fetch {
  const base = new URL(normalizeMediaProviderBaseUrl(baseUrl));
  const loopbackOrigin = configuredAudioLoopbackOrigin(base.href);
  validateAudioUrl(base, loopbackOrigin);
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const method = req.method;
    if (method !== "GET" && method !== "POST") throw new Error("Unsupported provider method");
    const api = url.origin === base.origin ||
      (base.origin === "https://fal.run" && url.origin === "https://queue.fal.run" && method === "GET");
    if (!api && (method !== "GET" || !DOWNLOAD_ORIGINS.has(url.origin))) {
      throw new Error("Unapproved provider destination");
    }
    const response = await requestProviderHttp(url, {
      method, signal: req.signal,
      headers: api ? Object.fromEntries(req.headers) : {},
      ...(req.body ? { body: new Uint8Array(await req.arrayBuffer()) } : {}),
    }, { label: "Provider", allowedFakeIpHosts: BUILTIN_PROVIDER_DNS_HOSTS, loopbackOrigin });
    if (response.status >= 300 && response.status < 400 || Number(response.headers.get("content-length")) > MAX_RESPONSE) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Rejected provider response");
    }
    if (!response.body) return response;
    let size = 0;
    return new Response(response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE) throw new Error("Provider response too large");
        controller.enqueue(chunk);
      },
    })), { status: response.status, headers: response.headers });
  };
}
