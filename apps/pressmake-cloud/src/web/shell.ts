import { parseCreatePath, STUDIO_V2_ACCEPT } from "@pressmake/cloud-contract";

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
  const create = parseCreatePath(url.pathname);
  if (create && create.kind !== "preview") return "zh-CN";
  const choices = (request.headers.get("accept-language") ?? "").split(",").map((item) => {
    const [tag, weight] = item.trim().split(/\s*;\s*q=/i);
    return { locale: language(tag), q: Number(weight ?? 1) };
  });
  return choices.filter((x) => x.locale && x.q > 0 && x.q <= 1).sort((a, b) => b.q - a.q)[0]?.locale ?? "en-US";
}

export const shellCssPath = "/assets/vg-shell-v2.css";
export const shellStylesheet = `<link rel="stylesheet" href="${shellCssPath}">`;
export const shellCss = `
:root{--vg-nav-height:52px;--vg-bg:#0D0E11;--vg-surface:#13151A;--vg-text:#f4f4f6;--vg-muted:#aaabb2;--vg-line:#ffffff14;--vg-focus:#a9d3ff;--vg-space:8px;--vg-safe:env(safe-area-inset-bottom,0px);--vg-motion:200ms cubic-bezier(.22,1,.36,1)}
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
@media(prefers-color-scheme:light){:root:has(.vg-nav[data-active="create"]){--vg-bg:#f5f6f8;--vg-surface:#fff;--vg-text:#18191c;--vg-muted:#585b64;--vg-line:#0002;--vg-focus:#226bb5}.vg-nav .vg-avatar{background:#0001}}
.vg-balance:empty{display:none}
.vg-nav[data-active="community"]~main .pm-gallery-stage{min-height:calc(100dvh - var(--vg-nav-height, 52px))}
@media(max-width:640px){
  .vg-nav[data-compact]{grid-template-columns:minmax(0,1fr) auto;gap:8px;padding-inline:8px;font-size:14px}
  .vg-nav[data-compact] .vg-brand{display:none}
  .vg-nav[data-compact] .vg-avatar{width:44px;height:44px;background:radial-gradient(circle,#ffffff1a 16px,transparent 16.5px);box-shadow:none}
  .vg-nav[data-compact] .vg-context{flex:1}
  .vg-nav .vg-account .vg-tabs{height:auto;display:grid;gap:0;padding:0!important;font-size:14px}
  .vg-account .vg-tabs a,.vg-nav .vg-account .vg-locale{height:44px;padding:0 12px!important;box-shadow:none}
  .vg-account .vg-tabs a[aria-current]{background:var(--vg-line);border-radius:8px}
  .vg-nav .vg-account .vg-locale{width:100%;font-size:14px}
  .vg-account{top:calc(100% + 4px)}
}
@media(prefers-color-scheme:light){.vg-nav[data-compact] .vg-avatar{background:radial-gradient(circle,#0001 16px,transparent 16.5px)}}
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
    <div class="vg-left"><a class="vg-brand" href="/" aria-label="VoxaGame"><svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2 4 8 1l14 8-6 3.5Z"/><path opacity=".8" d="M2 5.5 8 9v14l-6-3.5Z"/><path opacity=".58" d="M9.5 16.7 22 9.5V16L9.5 23Z"/></svg><span>VoxaGame</span></a><div class="vg-context" id="vg-context"></div></div>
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

// Static, same-origin code only. No request data or identity is interpolated into the script.
export const shellScript = `(()=>{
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
     if(result?.ok){window.dispatchEvent(new Event('vg-logout'));location.replace('/')}
   };
 }
 addEventListener('vg-logout',()=>{++seq;me=null;paint()});
 paint();refresh();
 addEventListener('vg-refresh',refresh);
 addEventListener('pageshow',e=>{if(e.persisted)refresh()});
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh()});
})();`;

// Pinned public artwork. template-covers.mjs verifies both indexes before export.
export const coverHashes = new Set([
  "e26706eb0994d10c2b76eaa52d86df4d58c8afda5d00f6d928666374453a27be",
  "863a36f7f1a2a3c446fff67ae47aa7299a270295130252c75ffaa44d54377544",
  "62af74692f5e7c52f8483ec211a38bbc930502e692a48b86af6a159d36e97032",
  "1678efc965d6a380d975eb1afe018efde3c9e4f70331e0fa22f5add552757af7",
  "9d5fe44302ab56b2f7db530716781f299227ae3b3696a28e491eda72361c4be6",
  "71dc7b0a0445aa0e1a8f1b7b2b0132c8a86f80d88339f6bd49aca3248ed3262f",
  "16884f58d913f262efa1eb03e05db83f39a40fca0ce39a0afe9e0f2383784760",
]);
