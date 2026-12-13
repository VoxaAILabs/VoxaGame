/**
 * Platform-wide Mobile Play Anti-Zoom & Touch-Selection Hardening
 *
 * Shared single source of truth used by:
 * - 2D/3D engine build outputs (`@pressmake/engine-phaser-2d`, `@pressmake/engine-three-3d`)
 *   so every template, blank/original AI game, single-HTML export, and cloud iframe is natively protected
 * - LAN QR preview server (`@pressmake/studio-host`) for legacy/pre-sealed bundles
 * - Cloud mobile play shell (`apps/pressmake-cloud`)
 */

export const MOBILE_ANTI_ZOOM_VIEWPORT_CONTENT =
  "width=device-width, initial-scale=1.0, maximum-scale=1.0, minimum-scale=1.0, user-scalable=no, viewport-fit=cover";

export const MOBILE_ANTI_ZOOM_STYLE_ID = "pm-mobile-anti-zoom-style";
export const MOBILE_ANTI_ZOOM_SCRIPT_ID = "pm-mobile-anti-zoom-guard";

export const MOBILE_ANTI_ZOOM_GUARD_CSS =
  "html,body{overscroll-behavior:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent;touch-action:manipulation;}" +
  "canvas{touch-action:none;}" +
  "input,textarea,select,[contenteditable='true']{-webkit-user-select:text;user-select:text;-webkit-touch-callout:default;}";

/**
 * Idempotent browser script that blocks iOS Safari / Chrome pinch-to-zoom,
 * multi-touch zoom, and rapid double-tap zoom on gameplay surfaces without
 * interfering with dual-thumb PointerEvents, regular UI clicks, or inputs.
 */
export const MOBILE_ANTI_ZOOM_GUARD_JS = `(function(){
"use strict";
if(typeof window==="undefined"||typeof document==="undefined")return;
if(window.__PRESSMAKE_MOBILE_ANTI_ZOOM_GUARD__)return;
window.__PRESSMAKE_MOBILE_ANTI_ZOOM_GUARD__=true;
function isEditable(t){
  if(!t||typeof t!=="object")return false;
  var tag=typeof t.tagName==="string"?t.tagName.toUpperCase():"";
  return tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT"||Boolean(t.isContentEditable);
}
function ensureStyle(){
  try{
    var head=document.head||document.documentElement;
    if(head&&!document.getElementById(${JSON.stringify(MOBILE_ANTI_ZOOM_STYLE_ID)})){
      var style=document.createElement("style");
      style.id=${JSON.stringify(MOBILE_ANTI_ZOOM_STYLE_ID)};
      style.textContent=${JSON.stringify(MOBILE_ANTI_ZOOM_GUARD_CSS)};
      head.insertBefore(style,head.firstChild);
    }
  }catch(_e){}
}
function blockGesture(ev){
  if(ev&&ev.cancelable)ev.preventDefault();
}
function blockMultiTouch(ev){
  if(ev&&ev.touches&&ev.touches.length>=2&&ev.cancelable&&!isEditable(ev.target)){
    ev.preventDefault();
  }
}
document.addEventListener("gesturestart",blockGesture,{passive:false});
document.addEventListener("gesturechange",blockGesture,{passive:false});
document.addEventListener("gestureend",blockGesture,{passive:false});
window.addEventListener("gesturestart",blockGesture,{passive:false});
window.addEventListener("gesturechange",blockGesture,{passive:false});
window.addEventListener("gestureend",blockGesture,{passive:false});
document.addEventListener("touchstart",blockMultiTouch,{passive:false});
document.addEventListener("touchmove",blockMultiTouch,{passive:false});
document.addEventListener("dblclick",function(ev){
  if(ev&&ev.cancelable&&!isEditable(ev.target))ev.preventDefault();
},{passive:false});
var lastTouchEndMs=0;
document.addEventListener("touchend",function(ev){
  if(!ev||(ev.touches&&ev.touches.length>0))return;
  var now=Date.now();
  var t=ev.target;
  if(now-lastTouchEndMs<=320&&ev.cancelable&&!isEditable(t)){
    var isCanvas=t&&typeof t.tagName==="string"&&t.tagName.toUpperCase()==="CANVAS";
    var isTouchNone=false;
    if(!isCanvas&&typeof Element==="function"&&t instanceof Element&&typeof window.getComputedStyle==="function"){
      try{isTouchNone=window.getComputedStyle(t).touchAction==="none";}catch(_e){}
    }
    if(isCanvas||isTouchNone)ev.preventDefault();
  }
  lastTouchEndMs=now;
},{passive:false});
if(document.readyState==="loading"){
  document.addEventListener("DOMContentLoaded",ensureStyle,{once:true});
}else{
  ensureStyle();
}
})();`;

const EXISTING_VIEWPORT_META_RE = /<meta\b[^>]*\bname\s*=\s*["']viewport["'][^>]*>/i;

/**
 * Replaces or inserts `<meta name="viewport">` locked against mobile pinch/double-tap zoom.
 */
export function hardenMobileViewportMeta(html: string): string {
  const metaTag = `<meta name="viewport" content="${MOBILE_ANTI_ZOOM_VIEWPORT_CONTENT}">`;
  if (EXISTING_VIEWPORT_META_RE.test(html)) {
    return html.replace(EXISTING_VIEWPORT_META_RE, () => metaTag);
  }
  const headOpenMatch = /<head\b[^>]*>/i.exec(html);
  if (headOpenMatch) {
    const insertAt = headOpenMatch.index + headOpenMatch[0].length;
    return `${html.slice(0, insertAt)}\n  ${metaTag}${html.slice(insertAt)}`;
  }
  return `${metaTag}\n${html}`;
}

/**
 * Hardens a built HTML game entry document with:
 * 1. Locked anti-zoom viewport meta (`user-scalable=no, maximum-scale=1.0, minimum-scale=1.0, viewport-fit=cover`)
 * 2. Base anti-selection / overscroll / canvas `touch-action: none` style (prepended in `<head>` so game CSS can override)
 * 3. Optional inline gesture guard script (set `includeInlineScript: false` when bundling the guard into
 *    same-origin `assets/main.js` so strict `script-src 'self'` CSP sandboxes stay zero-inline-script!)
 */
export function hardenGameHtmlForMobilePlay(
  html: string,
  options?: { readonly includeInlineScript?: boolean },
): string {
  const includeInlineScript = options?.includeInlineScript ?? true;
  let out = hardenMobileViewportMeta(html);
  const styleTag = `<style id="${MOBILE_ANTI_ZOOM_STYLE_ID}">${MOBILE_ANTI_ZOOM_GUARD_CSS}</style>`;
  const scriptTag = `<script id="${MOBILE_ANTI_ZOOM_SCRIPT_ID}">${MOBILE_ANTI_ZOOM_GUARD_JS}</script>`;

  if (!out.includes(`id="${MOBILE_ANTI_ZOOM_STYLE_ID}"`)) {
    const headOpenMatch = /<head\b[^>]*>/i.exec(out);
    if (headOpenMatch) {
      const insertAt = headOpenMatch.index + headOpenMatch[0].length;
      out = `${out.slice(0, insertAt)}\n  ${styleTag}${out.slice(insertAt)}`;
    } else {
      out = `${styleTag}\n${out}`;
    }
  }

  if (includeInlineScript && !out.includes(`id="${MOBILE_ANTI_ZOOM_SCRIPT_ID}"`)) {
    if (/<\/head>/i.test(out)) {
      out = out.replace(/<\/head>/i, () => `  ${scriptTag}\n</head>`);
    } else if (/<body[^>]*>/i.test(out)) {
      out = out.replace(/<body[^>]*>/i, (match) => `${match}\n  ${scriptTag}`);
    } else {
      out = `${out}\n${scriptTag}`;
    }
  }

  return out;
}
