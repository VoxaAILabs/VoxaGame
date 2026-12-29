import { renderShell, shellLocale, shellStylesheet } from "../web/shell.js";
import {
  PlayMountConfigSchema, WEB_STUDIO_ROUTES, buildGameIframeAttributes, buildPlayResponseHeaders,
  buildPortalCoverUrl, buildSandboxOrigin,
} from "@pressmake/cloud-contract";
import { generateOpaqueId, generateRandomToken } from "../auth/pkce.js";
import { unavailable, type FeatureRequest } from "../feature-routes.js";
import { candidateKey, eligible, intact, revision } from "./catalog.js";
import { audience, validateTicket, resolveProfile, SESSION_COOKIE, type PlayRequest } from "./authority.js";
import { parseCookieHeader } from "../auth/pkce.js";
import { feed } from "./feed.js";

export const RELAY_VERSION = "2";
const RELAY = WEB_STUDIO_ROUTES.playApi + "/mount.js?v=" + RELAY_VERSION;
const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const head = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">';

function html(ctx: FeatureRequest, body: string, releaseId?: string, headers?: Record<string, string>, status = 200) {
  return new Response(ctx.request.method === "HEAD" ? null : body, {
    status, headers: {
      ...buildPlayResponseHeaders(ctx.config.origins, releaseId),
      "cache-control": "no-store", "content-type": "text/html; charset=utf-8", ...headers,
    },
  });
}

const feedLabels = {
  "zh-CN": {title: "刷游戏", play: "试玩", empty: "暂无适合此设备的游戏。"},
  "en-US": {title: "Play", play: "Play", empty: "No more games for this device."},
};

export async function shell(ctx: PlayRequest) {
  const result = await feed(ctx, true);
  if (result instanceof Response) return result;
  const { page, headers } = result;
  const locale = ctx.config.ugcTrialEnabled && !ctx.request.headers.has("accept-language")
    && !ctx.url.searchParams.has("lang") && !ctx.request.headers.get("cookie")?.includes("vg_lang=")
    ? "zh-CN" : shellLocale(ctx.request);
  const labels = feedLabels[locale];
  const first = page.cards[0];
  const poster = first ? buildPortalCoverUrl(first.releaseId, first.poster, ctx.config.origins) : "";
  const preload = poster ? `<link rel="preload" as="image" href="${escape(poster)}" fetchpriority="high">` : "";
  const card = first
    ? `<article data-first-poster><img src="${escape(poster)}" fetchpriority="high" alt=""><h1 dir="auto">${escape(first.title)}</h1>
      <a href="/g/${first.releaseId}">${labels.play}</a></article>`
    : `<p>${labels.empty}</p>`;
  // The initial payload is inert. The web player owns focus and decides when
  // to mount after checking the device, network and foreground state.
  return html(ctx, `${head.replace('lang="en"','lang="'+locale+'"')}<title>${labels.title}</title>${preload}<style>
    body{margin:0;background:#101116;color:#fff;font:16px system-ui,sans-serif}
    #app{height:calc(100svh - var(--vg-nav-height, 52px));height:calc(100dvh - var(--vg-nav-height, 52px));overflow:hidden;display:grid;place-items:center}
    #app>article{position:relative;isolation:isolate;display:flex;flex-direction:column;align-items:flex-start;justify-content:end;
      box-sizing:border-box;width:100%;height:100%;padding:24px 20px;overflow:hidden}
    #app>article img,#app>article:after{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:-1}
    #app>article:after{content:"";background:linear-gradient(transparent 55%,#08090ceb)}
    #app>article h1{font-size:24px;overflow-wrap:anywhere;margin:0 0 12px}
    @media(min-width:900px){#app>article{width:min(1440px,100%);height:calc(100% - 32px);padding:32px;
      border-radius:20px;max-width:calc(min(1440px,100%) - 132px);transform:translateX(-50px)}}
    #app>article a{display:inline-block;background:#fff;color:#102118;font-weight:700;padding:.9rem 3rem;
      border-radius:2rem;text-decoration:none}
  </style>${shellStylesheet}</head><body>${renderShell("play", locale)}
    <main id="app" data-anonymous="${result.anonymous?"1":"0"}" data-profile="${result.deviceProfile}" data-filters="${escape(result.filters)}" data-play="1" data-posters="${ctx.config.ugcTrialEnabled && ctx.config.ugcStaticEnabled ? 1 : 0}" data-sandbox="${escape(ctx.config.origins.sandboxHostPattern)}" data-session-id="${escape(headers["x-play-session-id"]!)}">${card}</main>
    <script type="application/json" id="voxa-play-initial-feed" data-session-id="${escape(headers["x-play-session-id"]!)}" data-profile="${result.deviceProfile}" data-filters="${escape(result.filters)}"${result.includeSeen ? ' data-include-seen="1"' : ""}>${JSON.stringify(page).replaceAll("<", "\\u003c")}</script>
    <script type="module" src="/studio-assets/main.js"></script></body></html>`, undefined, headers);
}

export async function presentation(ctx: PlayRequest, releaseId: string) {
  const query = ctx.url.searchParams;
  const device = resolveProfile(ctx);
  const session = parseCookieHeader(ctx.request.headers.get("cookie")).get(SESSION_COOKIE);
  if (!device || !session || !query.has("profile")) return null;
  const viewer = await audience(ctx, session);
  if (!viewer) return null;
  if (["ticket", "batchId", "candidateId", "projectIdentity"].some(k => query.getAll(k).length !== 1)) return null;
  const projectIdentity = query.get("projectIdentity") ?? "";
  const ticket = await validateTicket(ctx.config.hashPepper, viewer.sessionHash, query.get("batchId") ?? "", {
    releaseId, projectIdentity, candidateId: query.get("candidateId") ?? "", ticket: query.get("ticket") ?? "",
  }, +ctx.now());
  if (ticket?.device !== device) return null;
  const current = await revision(ctx);
  const item = (await eligible(ctx, device, [releaseId])).get(candidateKey(releaseId, device));
  if (!item || item.projectIdentity !== projectIdentity || item.profile.manifestDigest !== ticket.digest ||
      !await intact(ctx, item) || await revision(ctx) !== current) return null;
  return item;
}

export async function mount(ctx: PlayRequest, releaseId: string) {
  const params = ctx.url.searchParams;
  const failure = () => {
    // Only a fully identified parent can receive a rejection. No ticket,
    // title, eligibility detail or game markup goes into the failure page.
    const rejected = PlayMountConfigSchema.safeParse({
      identity: { releaseId, artifactDigest: params.get("artifactDigest"),
        mountId: params.get("mountId"), generation: Number(params.get("generation")) },
      contractVersion: 1, challenge: params.get("challenge"), muted: true, inputOwner: false,
    });
    if (!rejected.success) return unavailable(ctx.request, 503);
    // New hosts negotiate an acknowledgement document even on rejection.
    // Its only job is to deliver the failure. Unnegotiated requests keep 503.
    const status = params.get("relay") === RELAY_VERSION ? 200 : 503;
    return html(ctx, head + '</head><body><script data-error="' + escape(JSON.stringify(rejected.data)) +
      '" src="' + RELAY + '"></script></body></html>', releaseId, undefined, status);
  };
  const item = await presentation(ctx, releaseId).catch(() => null);
  if (!item) return failure();
  const { manifest } = item;
  const config = PlayMountConfigSchema.safeParse({
    identity: {
      releaseId, artifactDigest: manifest.artifactDigest,
      mountId: params.get("mountId") ?? generateOpaqueId("mount"), generation: Number(params.get("generation") ?? 1),
    },
    contractVersion: manifest.contractVersion, challenge: params.get("challenge") ?? generateRandomToken(),
    muted: true, inputOwner: false,
  });
  if (!config.success || (params.has("artifactDigest") && params.get("artifactDigest") !== manifest.artifactDigest)) {
    return failure();
  }
  const locale = shellLocale(ctx.request);
  const iframe = buildGameIframeAttributes({
    releaseId, title: item.title, entryPath: manifest.entry, config: ctx.config.origins, locale,
  });
  const origin = buildSandboxOrigin(releaseId, ctx.config.origins);
  const encoded = escape(JSON.stringify(config.data));
  const { releaseId: release, artifactDigest, projectId, schemaVersion, contractVersion, engine, runtimeVersion,
    entry, files, sharedRuntime, splash, remix, ...declarations } = manifest;
  return html(ctx, `${head.replace('lang="en"', 'lang="' + locale + '"')}<title>Play</title></head><body>
    <template id="game"><iframe title="${escape(iframe.title)}" sandbox="${iframe.sandbox}" allow="${escape(iframe.allow)}"
      referrerpolicy="no-referrer" data-origin="${origin}" data-src="${escape(iframe.src)}" data-config="${encoded}"
      data-declarations="${escape(JSON.stringify(declarations))}"></iframe></template>
    <script src="${RELAY}"></script></body></html>`, releaseId);
}

// Report the outer document before constructing the live sandbox. Only the
// authenticated HELLO and READY handshake follows over the window channel.
export const MOUNT_RELAY = `(() => {
  "use strict";
  if (parent === window) return;
  const error = document.currentScript?.dataset.error;
  const template = document.getElementById("game");
  const frame = template?.content.firstElementChild;
  const config = JSON.parse(error || frame.dataset.config);
  parent.postMessage({ kind: "voxa:play:mount-ack", ...config.identity,
    challenge: config.challenge, status: error ? "error" : "ready",
    ...(error ? {code:"MOUNT_UNAVAILABLE"} : {}) }, location.origin);
  if (error) return;
  const declarations = JSON.parse(frame.dataset.declarations);
  const id = config.identity;
  const origin = frame.dataset.origin;
  let hello = null;
  // Recurse only to the depth of the trusted, schema-checked declarations.
  function matches(expected, value) {
    if (!expected || typeof expected !== "object") return value === expected;
    if (!value || typeof value !== "object" || Array.isArray(expected) !== Array.isArray(value)) return false;
    const keys = Object.keys(expected);
    return keys.length === Object.keys(value).length &&
      keys.every(key => Object.hasOwn(value, key) && matches(expected[key], value[key]));
  }
  function handshake(event) {
    const game = event.source === frame.contentWindow && event.origin === origin;
    const host = event.source === parent && event.origin === location.origin;
    if (!game && !host) return;
    const m = event.data;
    if (!m || m.version !== config.contractVersion || m.releaseId !== id.releaseId ||
        m.mountId !== id.mountId || m.generation !== id.generation || "buildId" in Object(m) ||
        m.artifactDigest !== id.artifactDigest || m.payload?.challenge !== config.challenge ||
        !Number.isSafeInteger(m.seq) || m.seq <= 0 || typeof m.requestId !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(m.requestId)) return;
    const envelope = { ...id, version: m.version, requestId: m.requestId, type: m.type, seq: m.seq };
    if (game && !hello && m.type === "HELLO" && event.ports.length === 0) {
      const payload = { challenge: config.challenge, declarations };
      if (!matches(payload, m.payload) || new TextEncoder().encode(JSON.stringify(payload)).length > 8192) return;
      parent.postMessage({ ...envelope, payload }, location.origin);
      hello = m.requestId;
    } else if (host && hello === m.requestId && m.type === "READY" && event.ports.length === 1) {
      removeEventListener("message", handshake);
      frame.contentWindow.postMessage({ ...envelope, payload: { challenge: config.challenge } }, origin, [event.ports[0]]);
    }
  }
  addEventListener("message", handshake);
  frame.style.position = "fixed";
  frame.style.inset = "0";
  frame.style.width = "100%";
  frame.style.height = "100%";
  frame.style.border = "0";
  frame.src = frame.dataset.src + "#voxaPlay=" + encodeURIComponent(JSON.stringify({ ...config, parentOrigin: location.origin }));
  template.replaceWith(frame);
})();`;
