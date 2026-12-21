import { buildPortalResponseHeaders, buildSandboxOrigin, CLOUD_API_ROUTES, CLOUD_REPORT_REASONS } from "@pressmake/cloud-contract";
import type { FeatureRequest } from "../feature-routes.js";
import { shellLocale } from "../web/shell.js";
import { requestBudget } from "./trials.js";
import { availableShare, permit, shareToken } from "./poster.js";

export const restrictedPermissions = "autoplay=(), camera=(), microphone=(), geolocation=(), payment=(), usb=(), " +
  "fullscreen=(), gamepad=(), accelerometer=(), gyroscope=(), display-capture=(), clipboard-read=(), clipboard-write=()";

const labels = {
  "zh-CN": {
    experiment: "实验作品", exit: "退出", report: "举报", play: "点击试玩", close: "关闭", send: "提交举报",
    stopped: "游戏启动中断。请退出并返回作品页。", details: "补充说明（可选）",
    reasons: ["恶意软件或诈骗", "侵犯版权", "色情或暴力", "骚扰或仇恨", "垃圾内容或无法运行", "侵犯隐私", "违法内容", "其他"],
  },
  "en-US": {
    experiment: "Experimental", exit: "Exit", report: "Report", play: "Play", close: "Close", send: "Submit report",
    stopped: "Launch interrupted. Exit to return to the poster.", details: "Details (optional)",
    reasons: ["Malware or phishing", "Copyright", "Sexual or violent content", "Harassment", "Spam or broken", "Privacy", "Illegal content", "Other"],
  },
};
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

export const unavailableShare = (): Response => new Response("Unavailable", {status: 404,
  headers: {"cache-control": "no-store", "content-security-policy": "default-src 'none'; frame-ancestors 'none'"}});

export async function standalone(ctx: FeatureRequest, releaseId: string, siteKey?: string): Promise<Response> {
  const {request, config} = ctx;
  const launch = request.method === "POST";
  if (!config.ugcOrigins || (launch && (request.headers.get("origin") !== config.origins.portalOrigin ||
      request.headers.get("sec-fetch-site") !== "same-origin" || request.headers.get("sec-fetch-dest") !== "document" ||
      request.headers.get("sec-fetch-user") !== "?1" || !request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")
      || !(Number(request.headers.get("content-length")) > 0 && Number(request.headers.get("content-length")) <= 4096)))) {
    return unavailableShare();
  }
  if (launch && !await requestBudget(ctx,"ugc_launch",120)) return unavailableShare();
  const item = await availableShare(ctx, releaseId);
  if (!item) return unavailableShare();
  const locale = request.headers.has("accept-language") || ctx.url.searchParams.has("lang") ||
    request.headers.get("cookie")?.includes("vg_lang=") ? shellLocale(request) : "zh-CN";
  const t = labels[locale];
  const origin = buildSandboxOrigin(releaseId, config.ugcOrigins);
  const until = +ctx.now() + 900_000;
  const token = launch ? await permit(ctx, item, new URLSearchParams(await request.text())).catch(() => null) : null;
  if (launch && !token) return unavailableShare();
  const poster = `/cdn/covers/${releaseId}.${item.cover_extension}`;
  const title = escape(item.title);
  const widget = siteKey ? `<div data-report-turnstile data-sitekey="${escape(siteKey)}"></div>` : "";
  const body = `<!doctype html><html lang="${locale}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${title} · VoxaGame</title><link rel="icon" href="data:,">
<style>
*{box-sizing:border-box}body{margin:0;background:#0d0e11;color:#f8f9fc;font:15px -apple-system,BlinkMacSystemFont,system-ui,sans-serif}
header{display:flex;align-items:center;padding:0 clamp(10px,2vw,28px);gap:12px;height:56px;border-bottom:1px solid rgba(255,255,255,0.08)}
header button{background:transparent;color:#b6bac5;font-size:14px}
header button:is(:hover,:focus-visible){background:#ffffff0e;color:white}
#exit{font-weight:600}
strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}span{margin-right:auto;color:#ced0d8;font-size:12px;background:#24252a;padding:4px 10px;border-radius:18px;white-space:nowrap}
a,button,select,textarea{font:inherit;color:inherit;background:#24252a;padding:10px 15px;border:0;border-radius:24px;text-decoration:none;cursor:pointer;white-space:nowrap}
main{display:grid;place-items:center;height:calc(100dvh - 56px);overflow:hidden}iframe{border:0;width:100%;height:100%}
article{text-align:center;width:min(92%,1080px)}img{width:100%;max-height:60dvh;object-fit:contain;border-radius:18px}
p{color:#aaabb2}article button{background:white;color:#121418;padding:14px 48px;font-weight:600}
aside{position:fixed;inset:0;background:#070809cc;padding:10vh 16px}aside div[role]{margin:auto;padding:24px;max-width:420px;border-radius:22px;background:#17181c}
textarea,select{width:100%;border-radius:10px;margin:12px auto}aside button{float:right}form button{float:none}
@media(max-width:540px){strong{display:none}header{font-size:14px}}
</style><header><a id="exit" href="${launch ? "/g/" + releaseId : "/"}">‹ &nbsp;${t.exit}</a>
<strong dir="auto">${title}</strong><span>${t.experiment}</span><button data-open-report>${t.report}</button></header>
${token ? `<main data-attempt="${token.attempt ?? ""}" data-src="${origin}/${escape(item.entry)}?launch=${token.token}" data-title="${title}" data-failure="${t.stopped}"></main>
<script defer src="/assets/ugc-launch.js"></script>` :
`<main><article><img src="${poster}" alt=""><h1 dir="auto">${title}</h1><p dir="auto">${escape(item.author_name)}</p>
<form action="/ugc/launch/${releaseId}?lang=${locale}" method="post" target="_blank" rel="noopener">
<input type="hidden" name="share" value="${await shareToken(ctx, item, until)}"><input type="hidden" name="until" value="${until}">
<button>${t.play}</button></form></article></main>`}
<aside id="pm-report-modal" hidden><div role="dialog" aria-modal="true"><button data-close-report>${t.close}</button><h2>${t.report}</h2>
<form id="pm-report-form" data-endpoint="${CLOUD_API_ROUTES.releaseReport(releaseId)}">
<select name="reason">${CLOUD_REPORT_REASONS.map((reason, i) => `<option value="${reason}">${t.reasons[i]}</option>`).join("")}</select>
<textarea name="details" maxlength="1000" placeholder="${t.details}"></textarea>${widget}
<div id="pm-report-status" role="status" hidden></div><button type="submit">${t.send}</button></form></div></aside>
<script defer src="/assets/portal-client.js"></script></html>`;
  return new Response(request.method === "HEAD" ? null : body, {headers: {
    ...buildPortalResponseHeaders({noindex:true, cacheControl:"no-store", allowTurnstile: !!siteKey,
      ...(launch ? {sandboxOrigin: origin} : {})}),
    "permissions-policy": restrictedPermissions, "cross-origin-opener-policy": "same-origin",
    "referrer-policy": "same-origin", "content-type": "text/html; charset=utf-8",
  }});
}

// The host keeps the attempt capability private. A load event ends the navigation
// watchdog but never proves a frame, gameplay or successful input.
export const launchScript = `
(() => {
  const host = document.querySelector("main");
  const frame = document.createElement("iframe");
  const key = "__Host-vg-failures";
  const read = () => Number(document.cookie.match(/(?:^|; )__Host-vg-failures=(\\d+)/)?.[1] || 0);
  const write = n => { document.cookie = key+"="+n+"; Path=/; Secure; SameSite=Strict"; };
  const interrupted = "vg:launch:pending";
  const controller = new AbortController();
  let timer, active = true, loaded = false, reserved = false;
  let attemptId = host.dataset.attempt;
  host.removeAttribute("data-attempt");
  function report(state) {
    if (attemptId) fetch("/api/v1/play/trial-event",{method:"POST",keepalive:true,
      headers:{"content-type":"application/json"},body:JSON.stringify({attemptId,state})}).catch(()=>{});
    attemptId = "";
  }
  function stop(failed, fault = "forced_teardown") {
    if (!active) return;
    report(failed ? fault : loaded ? "settled" : "abandoned");
    frame.inert = true;
    frame.style.pointerEvents = "none";
    controller.abort();
    clearTimeout(timer);
    active = false;
    frame.remove();
    if (failed) host.textContent = host.dataset.failure;
    else if (reserved && !loaded) write(Math.max(0, read()-1));
    try { sessionStorage.removeItem(interrupted); } catch {}
  }
  document.querySelector("[data-open-report]").addEventListener("click", () => {
    stop(false);
    host.textContent = host.dataset.failure;
  });
  document.getElementById("exit").onclick = () => { stop(false); window.close(); };
  window.addEventListener("pagehide", () => stop(false), {once:true});
  try {
    if (sessionStorage.getItem(interrupted) || read() >= 2) { stop(true); return; }
    sessionStorage.setItem(interrupted, "1");
    // The host-only session cookie survives a lost opener-less tab. Reserve
    // one failure until this navigation completes or the user exits.
    write(read()+1);
    reserved = true;
  } catch { stop(true); return; }
  frame.title = host.dataset.title;
  frame.sandbox = "allow-scripts allow-same-origin";
  frame.referrerPolicy = "no-referrer";
  frame.allow = "autoplay 'none'; fullscreen 'none'; gamepad 'none'";
  const started = performance.now();
  timer = setTimeout(() => stop(true,document.hidden ? "abandoned" : "timeout"), 10000);
  frame.addEventListener("error", () => stop(true,"resource_error"), {signal:controller.signal});
  frame.addEventListener("load", () => {
    if (!active || loaded || performance.now()-started >= 10000) { stop(true); return; }
    loaded = true;
    clearTimeout(timer);
    if (attemptId) timer = setTimeout(() => report(document.hidden ? "abandoned" : "settled"), 10000);
    sessionStorage.removeItem(interrupted);
    write(0);
  }, {signal:controller.signal});
  frame.src = host.dataset.src;
  host.removeAttribute("data-src");
  host.append(frame);
})();
`;
