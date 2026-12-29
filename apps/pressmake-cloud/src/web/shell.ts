import { officialCoverHashes, STUDIO_V2_ACCEPT } from "@pressmake/cloud-contract";

type Locale = "zh-CN" | "en-US";
function language(value?: string | null): Locale | undefined {
  return /^zh(?:-[a-z0-9]+)*$/i.test(value ?? "")
    ? "zh-CN"
    : /^en(?:-[a-z0-9]+)*$/i.test(value ?? "")
      ? "en-US"
      : undefined;
}

export function shellLocale(request: Request): Locale {
  const url = new URL(request.url);
  const explicit = language(url.searchParams.get("lang"));
  const cookie = language(request.headers.get("cookie")?.match(/(?:^|;\s*)vg_lang=([^;]+)/)?.[1]);
  if (explicit || cookie) return (explicit ?? cookie)!;
  // Public game links retain the published English edition by default.
  if (url.pathname.startsWith("/g/") || url.pathname.startsWith("/p/")) return "en-US";
  let best = 0, locale: Locale = "en-US";
  for (const item of (request.headers.get("accept-language") ?? "").split(",")) {
    const [tag, weight] = item.trim().split(/;\s*q=/i);
    const choice = language(tag?.trim());
    const priority = weight === undefined ? 1 : Number(weight);
    if (choice && priority <= 1 && priority > best) {
      best = priority;
      locale = choice;
    }
  }
  return locale;
}

export const shellCssPath = "/assets/vg-shell-v2.css";
export const shellStylesheet = `<link rel="stylesheet" href="${shellCssPath}">`;
export const shellCss = `
:root{color-scheme:dark;background:var(--vg-bg);--vg-nav-height:52px;--vg-bg:#0D0E11;--vg-surface:#13151A;--vg-text:#f4f4f6;--vg-muted:#aaabb2;--vg-line:#ffffff14;--vg-focus:#a9d3ff;--vg-space:8px;--vg-safe:env(safe-area-inset-bottom,0px);--vg-motion:200ms cubic-bezier(.22,1,.36,1)}
.vg-nav{position:sticky;top:0;z-index:40;background:var(--vg-bg);color:var(--vg-text);box-shadow:inset 0 -1px var(--vg-line);height:var(--vg-nav-height);display:grid;align-items:center;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);gap:12px;padding:0 24px;font:14px -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;font-variant-numeric:tabular-nums;box-sizing:border-box}
.vg-nav a{color:inherit;text-decoration:none}
.vg-nav button{cursor:pointer;color:inherit;border:0;background:none;font:inherit;padding:0}
.vg-nav :focus-visible{outline:2px solid var(--vg-focus);outline-offset:2px}
.vg-nav [hidden]{display:none!important}
.vg-left,.vg-tabs,.vg-end,.vg-context,.vg-actions,.vg-brand{display:flex;align-items:center;min-width:0;gap:12px;white-space:nowrap}
.vg-brand{font-size:18px;font-weight:600;letter-spacing:-.5px;gap:9px;flex:none}
.vg-tabs{height:100%;gap:32px;color:var(--vg-muted)}
.vg-tabs a,.vg-nav .vg-locale,.vg-login{display:flex;align-items:center;height:100%;min-height:44px}
.vg-tabs a[aria-current]{box-shadow:inset 0 -2px currentColor;color:var(--vg-text)}
.vg-tabs a:hover,.vg-nav .vg-locale:hover{color:var(--vg-text)}
.vg-end{justify-content:flex-end;gap:16px}
.vg-balance,.vg-nav .vg-locale{color:var(--vg-muted);font-size:13px}
.vg-nav .vg-avatar{width:32px;height:32px;flex:none;border-radius:50%;background:#ffffff18;box-shadow:inset 0 0 0 1px var(--vg-line)}
.vg-account{position:absolute;top:48px;right:12px;min-width:180px;padding:8px;max-height:70dvh;overflow:auto;background:var(--vg-surface);border-radius:14px;box-shadow:0 12px 36px #0004,inset 0 0 0 1px var(--vg-line)}
.vg-account>*{display:block;padding:12px!important}
.vg-account small{white-space:pre-line;color:var(--vg-muted)}
.vg-nav .pm-avatar-trigger{background:#303239}
.vg-nav .pm-signin-btn{padding:0 12px;background:#ffffff12}
@media(max-width:1120px){.vg-end{gap:10px}.vg-balance{display:none}.vg-tabs{gap:18px}.vg-nav{padding:0 14px}}
@media(max-width:900px){.vg-brand span{display:none}.vg-nav{font-size:13px}.vg-left,.vg-context,.vg-actions{gap:6px}}
@media(max-width:700px){.vg-nav{padding:0 10px;gap:8px;grid-template-columns:auto 1fr auto}.vg-tabs{gap:clamp(8px,3vw,12px);justify-content:center}.vg-end{gap:8px}.vg-nav .vg-avatar{height:28px;width:28px}.vg-left:has(.vg-context input:not([hidden])) .vg-brand{display:none}.vg-nav .vg-locale{font-size:12px}.vg-nav .pm-signin-btn{padding:0 6px}}
@media(max-width:420px){.vg-nav{font-size:12px;gap:4px;padding-inline:8px}.vg-end{gap:6px}.vg-left{gap:4px}.vg-brand svg{width:20px}}
:root[data-theme="light"]{color-scheme:light;--vg-bg:#f5f6f8;--vg-surface:#fff;--vg-text:#18191c;--vg-muted:#585b64;--vg-line:#0002;--vg-focus:#226bb5}
:root[data-theme="light"] .vg-nav .vg-avatar{background:#0001}
.vg-balance:empty{display:none}
.vg-nav[data-active="community"]~main .pm-gallery-stage{min-height:calc(100dvh - var(--vg-nav-height, 52px))}
@media(max-width:640px){
  .vg-nav[data-compact]{grid-template-columns:minmax(0,1fr) auto;gap:8px;padding-inline:8px;font-size:14px}
  .vg-nav[data-compact] .vg-brand{display:none}
  .vg-nav[data-compact] .vg-avatar{width:44px;height:44px;background:radial-gradient(circle,#ffffff1a 16px,transparent 16.5px);box-shadow:none}
  :root[data-theme="light"] .vg-nav[data-compact] .vg-avatar{background:radial-gradient(circle,#0001 16px,transparent 16.5px)}
  .vg-nav[data-compact] .vg-context{flex:1}
  .vg-nav .vg-account .vg-tabs{height:auto;display:grid;gap:0;padding:0!important;font-size:14px}
  .vg-account .vg-tabs a,.vg-nav .vg-account .vg-locale{height:44px;padding:0 12px!important;box-shadow:none}
  .vg-account .vg-tabs a[aria-current]{background:var(--vg-line);border-radius:8px}
  .vg-nav .vg-account .vg-locale{width:100%;font-size:14px}
  .vg-account{top:calc(100% + 4px)}
}
@media(prefers-reduced-motion:reduce){:root{--vg-motion:0s}}
`;

const unitLabels = {tokens:"文字",image:"图像",model3d:"模型",music:"音乐",sfx:"音效",speech:"语音"};
const labels = {
  "zh-CN": [
    "刷游戏",
    "发现社区",
    "创作",
    "EN",
    "登录",
    "我的发布",
    "退出登录",
    "额度",
    "未开通",
    "账户",
    "切换语言",
  ],
  "en-US": [
    "Play",
    "Discover",
    "Create",
    "中文",
    "Sign in",
    "My releases",
    "Sign out",
    "credits",
    "No credits set up",
    "Account",
    "Language",
  ],
};

export function renderShell(active: "play" | "community" | "create", locale: Locale, authHtml = "") {
  const t = labels[locale];
  const tabs = ["play", "community", "create"]
    .map(
      (id, i) =>
        `<a href="${["/play", "/", "/create"][i]}" data-label="${i}"${id === active ? ' aria-current="page"' : ""}>${t[i]}</a>`,
    )
    .join("");
  return `<header class="vg-nav" data-vg-shell="2" lang="${locale}" data-active="${active}">
    <div class="vg-left"><a class="vg-brand" href="/" aria-label="VoxaGame"><svg width="25" height="25" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><rect x="2" y="2" width="60" height="60" rx="14" fill="#FFD32E"/><rect x="3.5" y="3.5" width="57" height="57" rx="12.5" stroke="#14151A" stroke-width="3"/><g transform="rotate(-14 32 32)"><rect x="7" y="18.5" width="50" height="26" rx="13" fill="#14151A"/><path d="M18 24.5L30.5 31.5L18 38.5V24.5Z" fill="#FFD32E"/><rect x="38.5" y="24" width="4.5" height="15" rx="1.6" fill="#FF5333"/><rect x="33.25" y="29.25" width="15" height="4.5" rx="1.6" fill="#FF5333"/></g></svg><span>VoxaGame</span></a><div class="vg-context" id="vg-context"></div></div>
    <nav class="vg-tabs">${tabs}</nav>
    <div class="vg-end"><div class="vg-actions" id="vg-actions"></div>
      <button class="vg-locale" data-label="3" aria-label="${t[10]}">${t[3]}</button>
      <span class="vg-balance"></span>
      ${
        authHtml ||
        `<a class="vg-login" data-label="4" href="/">${t[4]}</a>
      <button class="vg-avatar" hidden aria-expanded="false" aria-controls="vg-account" aria-label="${t[9]}"></button>
      <div class="vg-account" id="vg-account" role="menu" hidden><small></small><a href="/?mine=1" data-label="5">${t[5]}</a><button data-label="6">${t[6]}</button></div>`
      }
    </div></header><script defer src="/assets/vg-shell-v2.js"></script>`;
}

// Explicit sign-out also works outside /create. Leave other accounts,
// unrelated keys and drafts awaiting reauthentication untouched.
export const clearCreatorDrafts = `function clearCreatorDrafts(owner){
  if(!owner)return;
  try{
    const prefix='vg-create-v1:['+JSON.stringify(owner)+',';
    for(const key of Object.keys(window.localStorage)){
      if(key.startsWith(prefix))window.localStorage.removeItem(key);
    }
  }catch{}
}`;

// Static, same-origin code only. No request data or identity is interpolated into the script.
export const shellScript = `(()=>{
 ${clearCreatorDrafts}
 const bar=document.querySelector('[data-vg-shell="2"]');
 if(!bar)return;
 const find=s=>bar.querySelector(s), avatar=find('.vg-avatar'), menu=find('.vg-account'), login=find('.vg-login');
 let lang=bar.lang, me, seq=0;
 const dictionary=${JSON.stringify(labels)};
 const narrow=matchMedia('(max-width:640px)'),tabs=find('.vg-tabs'),locale=find('.vg-locale');
 function compact(){
   if(bar.dataset.active!=='create'||!menu)return;
   const useDrawer=!!(narrow.matches&&me?.authenticated&&find('.vg-context input:not([hidden])'));
   if(useDrawer===bar.hasAttribute('data-compact'))return;
   bar.toggleAttribute('data-compact',useDrawer);
   if(useDrawer)menu.prepend(tabs,locale);
   else {bar.insertBefore(tabs,find('.vg-end'));find('.vg-end').insertBefore(locale,find('.vg-balance'))}
 }
 narrow.addEventListener('change',compact);
 if(avatar&&bar.dataset.active==='create')new MutationObserver(compact).observe(find('.vg-context'),
   {childList:true,subtree:true,attributeFilter:['hidden']});
 function paint(){
   document.documentElement.lang=lang;
   const t=dictionary[lang];
   bar.lang=lang;compact();
   bar.querySelectorAll('[data-label]').forEach(el=>el.textContent=t[el.dataset.label]);
   find('.vg-locale').setAttribute('aria-label',t[10]);
   const balance=find('.vg-balance');
   balance.textContent='';balance.title='';
   if(avatar){
     avatar.setAttribute('aria-label',t[9]);
     avatar.hidden=!me?.authenticated;
     login.hidden=!!me?.authenticated;
     if(me?.loginUrl && /^\\/(?![\\/\\\\])/.test(me.loginUrl))login.href=me.loginUrl;
     if(!me?.authenticated){menu.hidden=true;avatar.textContent='';find('small').textContent='';return}
     avatar.textContent=(me.user.displayName||me.user.handle).slice(0,1).toUpperCase();
   }
   if(!me?.authenticated||find('.pm-signin-btn'))return;
   const units=${JSON.stringify(unitLabels)};
   const details=me.balances.map(b=>(lang==='zh-CN'?units[b.unit]||b.unit:b.unit)+' · '+b.available.toLocaleString(lang)).join('\\n')||t[8];
   const tokens=me.balances.find(b=>b.unit==='tokens');
   balance.textContent=tokens?new Intl.NumberFormat(lang,{notation:'compact',maximumFractionDigits:1}).format(tokens.available)+' '+t[7]:t[8];
   balance.title=details;
   if(menu)find('small').textContent=details;
 }
 async function refresh(){
   const id=++seq;
   try{
     const response=await fetch('/api/v1/studio/me?return_to='+encodeURIComponent(location.pathname),{cache:'no-store',headers:{Accept:'${STUDIO_V2_ACCEPT}'}});
     const payload=await response.json();
     if(id!==seq)return;
     if(!response.ok||!payload.ok){
       if(response.status===401||response.status===403){
         const previous=me;me=null;paint();
         if(previous?.authenticated)window.dispatchEvent(new Event('vg-logout'));
       }
       return;
     }
     if(me?.authenticated&&me.user.id!==payload.data.user?.id)window.dispatchEvent(new Event('vg-logout'));
     me=payload.data;paint();
   }catch{}
 }
 const save=()=>{document.cookie='vg_lang='+lang+'; Path=/; SameSite=Lax; Secure'};
 if(new URL(location.href).searchParams.has('lang'))save();
 find('.vg-locale').onclick=()=>{
   if(menu&&!menu.hidden){menu.hidden=true;avatar.setAttribute('aria-expanded','false');avatar.focus()}
   lang=lang==='zh-CN'?'en-US':'zh-CN';save();
   const url=new URL(location.href);url.searchParams.set('lang',lang.slice(0,2));
   if(bar.dataset.active==='community'){location.assign(url);return}
   history.replaceState(history.state,'',url);paint();
   window.dispatchEvent(new CustomEvent('vg-locale',{detail:lang}));
 };
 if(avatar){
   function toggle(open){menu.hidden=!open;avatar.setAttribute('aria-expanded',String(open))}
   avatar.onclick=()=>toggle(menu.hidden);
   document.addEventListener('click',e=>{if(e.target!==avatar&&!menu.contains(e.target))toggle(false)});
   document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!menu.hidden){e.preventDefault();toggle(false);avatar.focus()}});
   find('[data-label="6"]').onclick=async()=>{
     const result=await fetch('/api/v1/auth/logout',{method:'POST'}).catch(()=>null);
     if(result?.ok){
       clearCreatorDrafts(me?.user?.id);
       window.dispatchEvent(new Event('vg-logout'));
       location.replace('/');
     }
   };
 }
 addEventListener('vg-logout',()=>{++seq;me=null;paint()});
 paint();refresh();
 addEventListener('vg-refresh',refresh);
 addEventListener('pageshow',e=>{if(e.persisted)refresh()});
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh()});
})();`;

// Only content addresses verified by the offline cover sync are public.
export const coverHashes = new Set<string>(Object.values(officialCoverHashes));
