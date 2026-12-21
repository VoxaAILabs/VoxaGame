import { STUDIO_PREVIEW_RELAY_PATH } from "@pressmake/cloud-contract";

// This document never receives the bearer URL over postMessage. The stage
// owner navigates the existing child after the wrapper has loaded. Only the
// initial handshake crosses this relay. The port itself goes end to end.
const relay = String.raw`(() => {
  "use strict";
  const frame = document.querySelector("iframe[data-preview-origin]");
  if (!frame || parent === window || parent !== top) return;
  const portal = location.origin;
  const origin = frame.dataset.previewOrigin;
  const expiresAt = frame.dataset.expires;
  const expires = Date.parse(expiresAt);
  if (!(expires > Date.now())) return;
  let challenge;
  const timer = setTimeout(close, expires - Date.now());
  function close() {
    clearTimeout(timer);
    removeEventListener("message", receive);
    removeEventListener("pagehide", close);
  }
  function receive(event) {
    if (Date.now() >= expires) return close();
    const msg = event.data;
    const id = msg?.identity;
    if (!id || msg.channel !== "studio-preview-v1" || msg.seq !== 1 || msg.expiresAt !== expiresAt ||
        typeof msg.challenge !== "string" || !/^[\w-]{22,128}$/.test(msg.challenge) ||
        Object.keys(msg).length !== 6 || Object.keys(id).length !== 4 ||
        id.mountId !== frame.dataset.mount || id.generation !== Number(frame.dataset.generation) ||
        id.buildId !== frame.dataset.build || id.artifactDigest !== frame.dataset.digest) return;
    if (event.source === frame.contentWindow && event.origin === origin && msg.type === "hello" &&
        !challenge && event.ports.length === 0) {
      challenge = msg.challenge;
      parent.postMessage(msg, portal);
    } else if (event.source === parent && event.origin === portal && msg.type === "connect" &&
               challenge === msg.challenge && event.ports.length === 1) {
      close();
      frame.contentWindow.postMessage(msg, origin, [event.ports[0]]);
    }
  }
  addEventListener("message", receive);
  addEventListener("pagehide", close);
})();`;

export function servePreviewRelay(request: Request): Response {
  const url = new URL(request.url);
  if (!["GET", "HEAD"].includes(request.method) || url.search || url.pathname !== STUDIO_PREVIEW_RELAY_PATH) {
    return new Response(null, {status: 404});
  }
  return new Response(request.method === "HEAD" ? null : relay, {headers: {
    "content-type": "application/javascript; charset=utf-8", "x-content-type-options": "nosniff",
    "cache-control": "no-store", "cross-origin-resource-policy": "same-origin", "referrer-policy": "no-referrer",
  }});
}
