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
export const MOBILE_ORIENTATION_META_NAME = "pressmake-orientation";
export const MOBILE_VIEWPORT_MODE_META_NAME = "pressmake-viewport-mode";
export const MOBILE_VIEWPORT_MODE_ATTR = "data-pressmake-viewport-mode";
export const MOBILE_ORIENTATION_OVERLAY_ID = "pm-orientation-guard";
export const MOBILE_ORIENTATION_STYLE_ID = "pm-orientation-guard-style";

export const MOBILE_ANTI_ZOOM_GUARD_CSS =
  ":root{--pm-safe-top:env(safe-area-inset-top,0px);--pm-safe-right:env(safe-area-inset-right,0px);--pm-safe-bottom:env(safe-area-inset-bottom,0px);--pm-safe-left:env(safe-area-inset-left,0px);}" +
  "html,body{overscroll-behavior:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent;touch-action:manipulation;}" +
  "canvas{touch-action:none;}" +
  "input,textarea,select,[contenteditable='true']{-webkit-user-select:text;user-select:text;-webkit-touch-callout:default;}";

export const MOBILE_ORIENTATION_GUARD_CSS =
  `#${MOBILE_ORIENTATION_OVERLAY_ID}{position:fixed;inset:0;z-index:2147483000;box-sizing:border-box;display:flex;align-items:center;justify-content:center;` +
  "padding:max(24px,env(safe-area-inset-top,0px)) max(24px,env(safe-area-inset-right,0px)) max(24px,env(safe-area-inset-bottom,0px)) max(24px,env(safe-area-inset-left,0px));" +
  "background:rgba(10,12,16,0.88);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);" +
  "color:rgba(255,255,255,0.94);font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','SF Pro Text','PingFang SC',sans-serif;" +
  "-webkit-font-smoothing:antialiased;opacity:0;visibility:hidden;pointer-events:none;touch-action:manipulation;}" +
  `#${MOBILE_ORIENTATION_OVERLAY_ID}[data-visible="true"]{opacity:1;visibility:visible;pointer-events:auto;}` +
  `#${MOBILE_ORIENTATION_OVERLAY_ID}[hidden]{display:none !important;pointer-events:none !important;}` +
  `#${MOBILE_ORIENTATION_OVERLAY_ID} .pm-og-card{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;text-align:center;max-width:296px;width:100%;}` +
  `#${MOBILE_ORIENTATION_OVERLAY_ID} .pm-og-icon{width:76px;height:76px;flex:0 0 76px;display:flex;align-items:center;justify-content:center;margin-bottom:22px;}` +
  `#${MOBILE_ORIENTATION_OVERLAY_ID} .pm-og-phone{transform-origin:32px 32px;animation:pm-og-rotate 2.6s cubic-bezier(0.22,1,0.36,1) infinite;}` +
  `@keyframes pm-og-rotate{0%,18%{transform:rotate(0deg);}52%,76%{transform:rotate(-90deg);}100%{transform:rotate(0deg);}}` +
  `@media (prefers-reduced-motion:reduce){#${MOBILE_ORIENTATION_OVERLAY_ID} .pm-og-phone{animation:none;transform:rotate(-90deg);}}` +
  `#${MOBILE_ORIENTATION_OVERLAY_ID} .pm-og-title{margin:0;font-size:18px;font-weight:600;letter-spacing:-0.015em;line-height:1.35;color:rgba(255,255,255,0.95);}` +
  `#${MOBILE_ORIENTATION_OVERLAY_ID} .pm-og-sub{margin:8px 0 0;font-size:13.5px;font-weight:400;line-height:1.55;color:rgba(255,255,255,0.58);}` +
  `#${MOBILE_ORIENTATION_OVERLAY_ID} .pm-og-dismiss{appearance:none;box-sizing:border-box;position:relative;z-index:1;flex:0 0 auto;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.06);color:rgba(255,255,255,0.82);` +
  "font-family:inherit;font-size:13.5px;font-weight:500;letter-spacing:-0.01em;margin-top:24px;min-width:184px;min-height:48px;padding:12px 22px;" +
  "border-radius:999px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;touch-action:manipulation;pointer-events:auto;" +
  "transition:background 140ms ease,color 140ms ease;}" +
  `#${MOBILE_ORIENTATION_OVERLAY_ID} .pm-og-dismiss:hover,#${MOBILE_ORIENTATION_OVERLAY_ID} .pm-og-dismiss:active{background:rgba(255,255,255,0.14);color:rgba(255,255,255,0.96);}`;

const MOBILE_ORIENTATION_PHONE_SVG =
  `<svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">` +
  `<path d="M47 17A21 21 0 0 0 21 14.5" stroke="rgba(255,255,255,0.34)" stroke-width="1.4" stroke-linecap="round"/>` +
  `<path d="M23.5 11.2L20.2 14.8L24.5 16.3" stroke="rgba(255,255,255,0.34)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>` +
  `<g class="pm-og-phone">` +
  `<rect x="21" y="13" width="22" height="38" rx="4.2" stroke="rgba(255,255,255,0.92)" stroke-width="1.6"/>` +
  `<line x1="29" y1="17.2" x2="35" y2="17.2" stroke="rgba(255,255,255,0.48)" stroke-width="1.4" stroke-linecap="round"/>` +
  `<line x1="28.5" y1="46.8" x2="35.5" y2="46.8" stroke="rgba(255,255,255,0.65)" stroke-width="1.4" stroke-linecap="round"/>` +
  `</g></svg>`;

/**
 * Idempotent browser script that blocks iOS Safari / Chrome pinch-to-zoom,
 * multi-touch zoom, and rapid double-tap zoom on gameplay surfaces without
 * interfering with dual-thumb PointerEvents, regular UI clicks, or inputs,
 * and shows an Apple Craft rotate-to-landscape guide when a landscape-declared
 * game is opened on a portrait mobile touch device.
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
var orientationDismissed=false;
var orientationNotified="";
var orientationLocaleOverride="";
function normalizeViewportMode(raw){
  var v=String(raw||"").trim().toLowerCase();
  if(v==="responsive"||v==="portrait"||v==="landscape")return v;
  return "";
}
function readDeclaredOrientation(){
  try{
    var root=document.documentElement;
    if(root&&typeof root.getAttribute==="function"){
      var runtimeMode=normalizeViewportMode(root.getAttribute(${JSON.stringify(MOBILE_VIEWPORT_MODE_ATTR)}));
      if(runtimeMode)return runtimeMode;
    }
    var metas=document.getElementsByTagName?document.getElementsByTagName("meta"):[];
    for(var j=0;j<metas.length;j++){
      var vm=metas[j];
      var vName=vm&&typeof vm.getAttribute==="function"?String(vm.getAttribute("name")||"").trim().toLowerCase():"";
      if(vName===${JSON.stringify(MOBILE_VIEWPORT_MODE_META_NAME)}){
        var vContent=normalizeViewportMode(vm.getAttribute("content"));
        if(vContent)return vContent;
      }
    }
    if(root&&typeof root.getAttribute==="function"){
      var attr=normalizeViewportMode(root.getAttribute("data-pressmake-orientation"));
      if(attr)return attr;
    }
    for(var i=0;i<metas.length;i++){
      var m=metas[i];
      var name=m&&typeof m.getAttribute==="function"?String(m.getAttribute("name")||"").trim().toLowerCase():"";
      if(name===${JSON.stringify(MOBILE_ORIENTATION_META_NAME)}){
        var content=normalizeViewportMode(m.getAttribute("content"));
        if(content)return content;
      }
    }
  }catch(_e){}
  return "";
}
function notifyParentOrientation(pref){
  if(window.location&&String(window.location.hash||"").indexOf("#voxaPlay=")===0)return;
  if(!pref||pref===orientationNotified)return;
  orientationNotified=pref;
  try{
    if(window.parent&&window.parent!==window&&typeof window.parent.postMessage==="function"){
      window.parent.postMessage({type:"pressmake:orientation",orientation:pref},"*");
    }
  }catch(_e){}
}
function isPortraitGuardBypassed(){
  try{
    if(typeof window.__pmReadDeliveryHealth==="function")return true;
    var search=window.location&&typeof window.location.search==="string"?window.location.search:"";
    if(/(?:^|[?&])pm_allow_portrait=1(?:&|$)/i.test(search))return true;
  }catch(_e){}
  return false;
}
function isCoarseTouchMobile(){
  try{
    if(typeof window.matchMedia==="function"&&window.matchMedia("(pointer: coarse)").matches)return true;
    if(typeof navigator!=="undefined"&&typeof navigator.maxTouchPoints==="number"&&navigator.maxTouchPoints>0)return true;
  }catch(_e){}
  return false;
}
function resolveOrientationLocale(){
  if(orientationLocaleOverride==="zh"||orientationLocaleOverride==="en")return orientationLocaleOverride;
  try{
    var search=window.location&&typeof window.location.search==="string"?window.location.search:"";
    var m=/(?:^|[?&])lang=([^&]+)/i.exec(search);
    if(m&&m[1]){
      var qLang=decodeURIComponent(m[1]).trim().toLowerCase();
      if(qLang.indexOf("zh")===0)return "zh";
      if(qLang.indexOf("en")===0)return "en";
    }
  }catch(_e){}
  try{
    var docLang=document.documentElement&&typeof document.documentElement.lang==="string"?document.documentElement.lang.trim().toLowerCase():"";
    if(docLang.indexOf("zh")===0)return "zh";
    if(docLang.indexOf("en")===0)return "en";
  }catch(_e){}
  try{
    var navLang=typeof navigator!=="undefined"&&typeof navigator.language==="string"?navigator.language.trim().toLowerCase():"";
    if(navLang.indexOf("zh")===0)return "zh";
  }catch(_e){}
  return "en";
}
function ensureOrientationStyle(){
  try{
    var head=document.head||document.documentElement;
    if(head&&!document.getElementById(${JSON.stringify(MOBILE_ORIENTATION_STYLE_ID)})){
      var style=document.createElement("style");
      style.id=${JSON.stringify(MOBILE_ORIENTATION_STYLE_ID)};
      style.textContent=${JSON.stringify(MOBILE_ORIENTATION_GUARD_CSS)};
      head.appendChild(style);
    }
  }catch(_e){}
}
function ensureOrientationOverlay(){
  var existing=document.getElementById(${JSON.stringify(MOBILE_ORIENTATION_OVERLAY_ID)});
  if(existing)return existing;
  var host=document.body||document.documentElement;
  if(!host||typeof document.createElement!=="function")return null;
  ensureOrientationStyle();
  var el=document.createElement("div");
  el.id=${JSON.stringify(MOBILE_ORIENTATION_OVERLAY_ID)};
  el.setAttribute("role","dialog");
  el.setAttribute("aria-modal","true");
  el.setAttribute("aria-hidden","true");
  el.setAttribute("data-visible","false");
  el.innerHTML='<div class="pm-og-card">'
    +'<div class="pm-og-icon">'+${JSON.stringify(MOBILE_ORIENTATION_PHONE_SVG)}+'</div>'
    +'<h2 class="pm-og-title"></h2>'
    +'<p class="pm-og-sub"></p>'
    +'<button class="pm-og-dismiss" type="button" data-pm-orientation-dismiss="1"></button>'
    +'</div>';
  var btn=el.querySelector("[data-pm-orientation-dismiss]");
  if(btn){
    var dismissOverlay=function(ev){
      if(ev&&typeof ev.preventDefault==="function"&&ev.cancelable)ev.preventDefault();
      if(ev&&typeof ev.stopPropagation==="function")ev.stopPropagation();
      if(orientationDismissed)return;
      orientationDismissed=true;
      el.setAttribute("data-visible","false");
      el.setAttribute("aria-hidden","true");
      el.hidden=true;
      try{
        var EventCtor=(typeof window.Event==="function"?window.Event:(typeof Event==="function"?Event:null));
        if(typeof window.dispatchEvent==="function"&&EventCtor){
          window.dispatchEvent(new EventCtor("pressmake:orientation-dismissed"));
        }
      }catch(_e){}
    };
    btn.addEventListener("click",dismissOverlay);
  }
  host.appendChild(el);
  return el;
}
function applyOrientationCopy(el,lang){
  if(!el)return;
  if(el.getAttribute("data-lang")===lang)return;
  el.setAttribute("data-lang",lang);
  var isZh=lang==="zh";
  var titleEl=el.querySelector(".pm-og-title");
  var subEl=el.querySelector(".pm-og-sub");
  var btnEl=el.querySelector("[data-pm-orientation-dismiss]");
  if(titleEl)titleEl.textContent=isZh?"\u8bf7\u5c06\u624b\u673a\u6a2a\u5c4f\u6e38\u73a9":"Rotate to Landscape";
  if(subEl)subEl.textContent=isZh?"\u6a2a\u5c4f\u53ef\u83b7\u5f97\u5b8c\u6574\u89c6\u91ce\u4e0e\u6700\u4f73\u64cd\u63a7\u4f53\u9a8c":"Turn your phone sideways for full view and best controls";
  if(btnEl)btnEl.textContent=isZh?"\u4ecd\u8981\u7ad6\u5c4f\u7ee7\u7eed":"Continue in portrait";
  el.setAttribute("aria-label",isZh?"\u8bf7\u5c06\u624b\u673a\u6a2a\u5c4f\u6e38\u73a9":"Rotate to Landscape");
}
function syncOrientationGuard(){
  try{
    var pref=readDeclaredOrientation();
    if(pref)notifyParentOrientation(pref);
    var isPortraitAdaptable=pref==="responsive"||pref==="portrait";
    var w=Number(window.innerWidth)||0;
    var h=Number(window.innerHeight)||0;
    var shouldShow=!orientationDismissed&&!isPortraitAdaptable&&pref==="landscape"&&!isPortraitGuardBypassed()&&isCoarseTouchMobile()&&h>w&&Math.min(w,h)<=600;
    var existing=document.getElementById(${JSON.stringify(MOBILE_ORIENTATION_OVERLAY_ID)});
    if(shouldShow){
      var overlay=existing||ensureOrientationOverlay();
      if(!overlay)return;
      applyOrientationCopy(overlay,resolveOrientationLocale());
      overlay.hidden=false;
      overlay.setAttribute("aria-hidden","false");
      overlay.setAttribute("data-visible","true");
    }else if(existing){
      existing.setAttribute("data-visible","false");
      existing.setAttribute("aria-hidden","true");
      existing.hidden=true;
    }
  }catch(_e){}
}
window.__PRESSMAKE_SYNC_ORIENTATION_GUARD__=syncOrientationGuard;
function initGuards(){
  ensureStyle();
  syncOrientationGuard();
  try{
    if(typeof MutationObserver==="function"&&document.documentElement){
      var obs=new MutationObserver(syncOrientationGuard);
      obs.observe(document.documentElement,{attributes:true,attributeFilter:[${JSON.stringify(MOBILE_VIEWPORT_MODE_ATTR)},"data-pressmake-orientation"]});
    }
  }catch(_e){}
}
window.addEventListener("resize",syncOrientationGuard);
window.addEventListener("orientationchange",syncOrientationGuard);
window.addEventListener("pressmake:viewport-mode",syncOrientationGuard);
window.addEventListener("message",function(ev){
  if(ev&&ev.data&&ev.data.type==="pressmake:set-locale"){
    var rawLoc=String(ev.data.locale||ev.data.lang||"").trim().toLowerCase();
    if(rawLoc.indexOf("zh")===0)orientationLocaleOverride="zh";
    else if(rawLoc.indexOf("en")===0)orientationLocaleOverride="en";
    setTimeout(syncOrientationGuard,0);
  }
});
try{
  if(typeof window.matchMedia==="function"){
    var mq=window.matchMedia("(orientation: landscape)");
    if(mq&&typeof mq.addEventListener==="function"){
      mq.addEventListener("change",syncOrientationGuard);
    }else if(mq&&typeof mq.addListener==="function"){
      mq.addListener(syncOrientationGuard);
    }
  }
}catch(_e){}
if(document.readyState==="loading"){
  document.addEventListener("DOMContentLoaded",initGuards,{once:true});
}else{
  initGuards();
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
