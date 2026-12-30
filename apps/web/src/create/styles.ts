export const CREATE_STUDIO_CSS = `
:root {
  color-scheme:dark;
  --vs-bg:var(--vg-bg,#0d0e11);--vs-rail:var(--vg-surface,#13151a);
  --vs-text:var(--vg-text,#f4f4f6);--vs-muted:var(--vg-muted,#aaabb2);
  --vs-glass:rgba(28,30,36,.84);--vs-line:var(--vg-line,#ffffff14);
  --vs-highlight:#ffffff1a;--vs-hover:#ffffff0e;--vs-bubble:#22252d;
  --vs-fill:#fff;--vs-ink:#0d0e11;--vs-danger:#ff817b;
  --vs-font:-apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text","PingFang SC",sans-serif;
}
:root[data-theme="light"]{
  color-scheme:light;--vs-glass:#fffffff0;--vs-bubble:#e8e9ee;--vs-highlight:#1818201c;--vs-hover:#1a1a200c;--vs-fill:#141519;--vs-ink:white;--vs-danger:#aa2626
}
body{margin:0;background:var(--vs-bg);color:var(--vs-text);font:14px var(--vs-font)}
.vs-shell,.vs-shell *,.vs-left *,.vs-actions *{box-sizing:border-box;font-variant-numeric:tabular-nums}
.vs-shell{position:relative;height:calc(100svh - var(--vg-nav-height,0px));height:calc(100dvh - var(--vg-nav-height,0px));overflow:hidden;display:flex;flex-direction:column;line-height:1.55;-webkit-font-smoothing:antialiased}
.vs-shell [hidden],.vs-left [hidden],.vs-actions [hidden]{display:none!important}
.vs-shell button,.vs-fallback button,.vs-left button,.vs-actions button,.vs-shell a{font:inherit;cursor:pointer;border:0;background:none;padding:0;color:inherit;text-decoration:none}
.vs-shell .vs-dock button:disabled{cursor:wait}
.vs-shell button:disabled{cursor:default;opacity:.48}
.vs-shell :focus-visible,.vs-fallback :focus-visible{outline:2px solid var(--vg-focus,#a9d3ff);outline-offset:2px}
.vs-shell :is(.vs-btn,.vs-muted,.vs-primary,.vs-danger,.vs-stop,.vs-more,.vs-latest),.vs-actions .vs-publish-btn{display:inline-flex;align-items:center;justify-content:center;padding:8px 14px;border-radius:9px;line-height:1.4;font-weight:500}
.vs-shell .vs-primary{background:var(--vs-fill);color:var(--vs-ink);font-weight:600;min-height:36px}
.vs-shell .vs-danger{background:#ce3631;color:white}
.vs-shell .vs-stop{color:var(--vs-muted);min-height:44px}
.vs-shell .vs-stop:enabled:hover{color:var(--vs-danger)}
.vs-shell :is(.vs-muted,.vs-more,.vs-model-btn),.vs-meta,.vs-actions .vs-history-btn{color:var(--vs-muted);font-size:13px}
@media(hover:hover) and (pointer:fine){
  .vs-shell button:is(.vs-btn,.vs-muted,.vs-model-btn,.vs-more):hover,.vs-actions .vs-publish-btn:enabled:hover{background:var(--vs-hover);color:var(--vs-text)}
}
.vs-shell small,.vs-shell summary,.vs-template-desc{display:block;color:var(--vs-muted);font-size:13px;font-weight:400}
.vs-shell h1,.vs-shell h2,.vs-shell p{margin:0}
.vs-fallback,.vs-left,.vs-actions,.vs-bar,.vs-tabs{display:flex;align-items:center;gap:12px;min-width:0}
.vs-fallback{height:52px;padding-inline:16px;justify-content:space-between;box-shadow:inset 0 -1px var(--vs-line)}
.vs-actions{flex:none}
.vs-left .vs-toggle{display:grid;place-items:center;width:34px;height:44px;flex:none}
.vs-toggle:before{content:"";width:17px;height:13px;border-radius:4px;box-shadow:inset 0 0 0 1.4px currentColor;background:linear-gradient(90deg,transparent 5px,currentColor 5px 6px,transparent 6px);opacity:.74}
.vs-left .vs-title-input{background:none;color:inherit;border:none;font:600 14px var(--vs-font);width:auto;field-sizing:content;min-width:48px;max-width:170px;text-overflow:ellipsis;padding:8px 0}
.vs-actions .vs-publish-btn{background:var(--vs-highlight);padding:7px 14px;border-radius:20px;font-weight:600}
.vs-actions .vs-publish-btn:disabled{cursor:default;opacity:.55;background:var(--vs-hover);box-shadow:inset 0 0 0 1px var(--vs-line)}
.vs-actions .vs-history-btn{min-height:44px}
.vs-workspace{flex:1;min-height:0;display:grid;grid-template-columns:clamp(360px,33.333%,520px) minmax(0,1fr)}
.vs-rail{position:absolute;inset:0 auto 0 0;width:min(282px,84vw);z-index:12;background:var(--vs-rail);padding:26px 22px;box-shadow:inset -1px 0 var(--vs-line);overflow:auto;overscroll-behavior:contain}
.vs-shell[data-rail=closed] .vs-rail,.vs-shell[data-rail=closed] .vs-scrim,.vs-tabs,.vs-shell[data-home=true] .vs-scrim{display:none}
.vs-shell[data-home=true][data-rail=open] .vs-workspace{margin-left:282px}
.vs-shell .vs-scrim{position:absolute;inset:0;z-index:11;background:#0005}
.vs-rail .vs-new{width:100%;height:39px;background:var(--vs-highlight);border-radius:10px;font-weight:500;white-space:pre}
.vs-rail h2{font-weight:500;font-size:13px;color:var(--vs-muted);margin:26px 4px 9px}
.vs-project{display:flex;align-items:center;border-radius:10px;gap:4px;padding:10px 4px}
.vs-project:hover,.vs-project:has([aria-current]){background:var(--vs-hover)}
.vs-project .vs-open{display:flex;gap:12px;text-align:left;align-items:center;flex:1;min-width:0}
.vs-open .vs-art{width:72px;border-radius:8px;flex:none}
.vs-open span,.vs-open strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.vs-open strong{font-size:14px;font-weight:550}
.vs-open small{font-size:12px;margin-top:2px}
.vs-rail .vs-archive{opacity:0;flex:none;width:24px;height:40px;color:var(--vs-muted)}
.vs-project:hover .vs-archive,.vs-project:focus-within .vs-archive{opacity:1}
.vs-projects>p{font-size:13px;color:var(--vs-muted)}
.vs-chat{min-width:0;min-height:0;display:flex;flex-direction:column;position:relative}
.vs-stream{flex:1 1 auto;overflow:auto;overscroll-behavior:contain;padding:32px 28px 8px;scrollbar-width:thin;overflow-anchor:none;overflow-wrap:anywhere}
.vs-composer{flex:none;background:var(--vs-glass);border-radius:16px;padding:14px 16px;margin:16px 20px max(20px,var(--vg-safe,0px));box-shadow:inset 0 0 0 1px var(--vs-highlight),0 6px 22px #0001;backdrop-filter:blur(24px) saturate(180%)}
.vs-composer:focus-within{box-shadow:inset 0 0 0 1px var(--vs-muted)}
.vs-composer textarea{width:100%;background:none;display:block;border:0;outline:none!important;resize:none;color:inherit;font:14px/1.55 var(--vs-font);height:40px;padding:0}
.vs-composer textarea::placeholder{color:var(--vs-muted);opacity:1}
.vs-bar .vs-model-btn{white-space:nowrap;text-overflow:ellipsis;min-width:0;overflow:hidden;padding:7px 4px;border-radius:8px}
.vs-bar .vs-primary{flex:none;margin-left:auto;padding:8px 18px}
.vs-workspace[data-home=false] .vs-bar .vs-primary:not([data-retry=true]){height:28px;width:28px;min-height:28px;padding:0;border-radius:50%;font-size:19px}
.vs-workspace[data-home=true]{display:block;overflow:auto;overscroll-behavior:contain}
.vs-workspace[data-home=true] .vs-chat{max-width:1360px;margin:0 auto;padding:clamp(48px,9vh,108px) 44px 64px}
.vs-workspace[data-home=true] .vs-stream{flex:none;padding:0;order:0;margin:0 auto;max-width:700px}
.vs-workspace[data-home=true] .vs-stage{display:none}
.vs-workspace h1{text-align:center;font-size:clamp(29px,2.8vw,40px);line-height:1.25;letter-spacing:-.035em;font-weight:650;margin-bottom:34px}
.vs-workspace[data-home=true] :is(.vs-stream:has(.vs-remix-banner),.vs-composer){width:min(100%,704px);max-width:none;margin:0 auto}
.vs-workspace[data-home=true] .vs-composer{background:color-mix(in srgb,var(--vs-bubble) 82%,var(--vs-rail));padding:18px 18px 16px}
.vs-workspace[data-home=true] textarea{height:82px;font-size:16px}
.vs-engines{display:flex;background:var(--vs-hover);padding:3px;border-radius:10px}
.vs-engines .vs-btn{width:44px;padding:6px;border-radius:7px;color:var(--vs-muted)}
.vs-engines .vs-btn[aria-pressed=true],.vs-tabs [aria-pressed=true],.vs-model-efforts [aria-pressed=true]{background:var(--vs-highlight);color:var(--vs-text)}
:root[data-theme="light"] .vs-workspace[data-home=true] .vs-composer{background:#fff;box-shadow:0 3px 8px #151c2d08,0 12px 36px #151c2d0d}
:root[data-theme="light"] .vs-workspace[data-home=true] .vs-composer:focus-within{box-shadow:0 0 0 1px #151c2d24,0 12px 36px #151c2d14}
:root[data-theme="light"] .vs-engines{background:#eff0f3}
:root[data-theme="light"] .vs-engines .vs-btn[aria-pressed=true]{background:#fff;box-shadow:0 1px 3px #151c2d1a,0 2px 6px #151c2d0a}
.vs-gallery{margin-top:clamp(50px,8vh,84px)}
.vs-gallery h2{font-size:17px;font-weight:550;color:var(--vs-muted);margin-bottom:16px}
.vs-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:32px 24px}
@media(min-width:1280px){
  .vs-grid{grid-template-columns:repeat(4,minmax(0,1fr))}
  .vs-workspace[data-home=true] .vs-chat{padding-block:clamp(36px,5vh,84px)}
  .vs-gallery{margin-top:clamp(40px,5vh,72px)}
}
.vs-grid .vs-tile{text-align:left;display:block;min-width:0;align-self:start}
.vs-art,.vs-version{display:block;aspect-ratio:16/9;position:relative;overflow:hidden;border-radius:13px}
.vs-art img{width:100%;height:100%;object-fit:cover;display:block;transition:transform var(--vg-motion,200ms ease)}
.vs-art:after{content:"";position:absolute;inset:0;box-shadow:inset 0 0 0 1px #ffffff14;border-radius:inherit}
.vs-tile:hover img{transform:scale(1.02)}
.vs-tile strong{display:block;margin-top:9px;font-size:16px;font-weight:600}
.vs-tile small{margin-top:2px}
.vs-try-tile{min-width:0;position:relative}
.vs-try-tile .vs-tile{width:100%}
.vs-try-tile .vs-art:before{content:"▶";position:absolute;z-index:1;bottom:10px;left:10px;background:#12151cbd;color:white;display:grid;place-items:center;width:33px;height:32px;border-radius:8px;font-size:14px;padding-left:2px}
.vs-try-tile .vs-use-template{padding:7px 0;font-size:12px;color:var(--vs-muted);text-decoration:underline;text-underline-offset:3px}
.vs-try-tile .vs-use-template:hover{color:var(--vs-text)}
.vs-message{font-size:14px;line-height:1.65;margin-bottom:10px}
.vs-body,.vs-check-details{white-space:pre-wrap}
.vs-user{max-width:85%;width:fit-content;margin:30px 0 24px auto;padding:11px 16px;background:var(--vs-bubble);border-radius:16px}
.vs-message:first-of-type{margin-top:0}
.vs-assistant .vs-body[data-result=warning]:before{content:"!";color:var(--vs-danger);font-weight:700;padding-right:9px}
.vs-assistant .vs-body:not([data-suggestion],[data-result]):before{content:"✓";color:var(--vs-muted);padding-right:9px}
.vs-suggestion-label{display:block;font-size:13px;font-weight:550;color:var(--vs-muted);margin-bottom:4px}
.vs-suggestion-label:before{content:"✦";padding-right:7px}
.vs-message details{margin-top:8px}
.vs-message summary{cursor:pointer;padding-block:6px;display:list-item}
.vs-message code,.vs-file,.vs-stream pre{font:12px/1.6 ui-monospace,monospace;color:var(--vs-muted);white-space:pre-wrap;overflow-wrap:anywhere}
.vs-question{white-space:pre-wrap;overflow-wrap:anywhere;font-size:16px;line-height:1.6;font-weight:500}
.vs-progress{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:13px;color:var(--vs-muted)}
.vs-progress .vs-stop{margin-left:auto}
.vs-latest{position:absolute;bottom:128px;align-self:center;background:var(--vs-rail)!important;box-shadow:0 4px 16px #0004;z-index:2}
.vs-pair{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:14px 0}
.vs-side{text-align:left}
.vs-version{display:grid;place-items:center;background:linear-gradient(125deg,#252934,#414759);font:500 24px var(--vs-font);color:#fff}
.vs-side:last-child .vs-version{background:linear-gradient(125deg,#353340,#5e6174)}
.vs-version img{position:absolute;inset:0;height:100%;width:100%;object-fit:cover;display:block}
.vs-side small{margin-top:5px}
.vs-message .vs-btn{background:var(--vs-hover);padding:6px 12px;font-size:13px}
.vs-problem:not(:empty){padding:16px 0}
.vs-remix-banner{display:grid;gap:3px 18px;margin-bottom:12px;padding:14px 17px;border:1px solid var(--vs-highlight);border-radius:16px;background:var(--vs-rail)}
.vs-remix-heading{font-size:13px;font-weight:500;color:var(--vs-muted)}
.vs-remix-source{font-size:16px;font-weight:600;line-height:1.4}
.vs-remix-banner .vs-remix-actions{margin-top:9px}
.vs-remix-banner .vs-btn{min-height:44px;padding-inline:16px;border:1px solid color-mix(in srgb,var(--vs-text) 38%,var(--vs-rail));border-radius:24px;background:color-mix(in srgb,var(--vs-text) 10%,var(--vs-rail));color:var(--vs-text)}
@media(hover:hover) and (pointer:fine){
  .vs-remix-banner .vs-btn:enabled:hover{background:color-mix(in srgb,var(--vs-text) 18%,var(--vs-rail));border-color:var(--vs-muted)}
}
@media(min-width:701px){
  .vs-workspace[data-home=true] .vs-remix-banner:has(.vs-remix-actions){grid-template-columns:minmax(0,1fr) auto}
  .vs-workspace[data-home=true] .vs-remix-banner .vs-remix-actions{grid-area:1/2/4;align-self:center;margin:0}
}
.vs-draft:not(:empty){display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap}
.vs-notice:not(:empty){color:var(--vs-muted);padding:12px 20px;text-align:center}
.vs-stage{min-height:0;min-width:0;background:var(--vs-rail);color:#f4f4f6;position:relative;display:grid;place-items:center;overflow:hidden;isolation:isolate}
.vs-stage-iframe{position:absolute;inset:0;width:100%;height:calc(100% - 52px - var(--vg-safe,0px));border:0;z-index:0}
.vs-shell .vs-moment{display:flex;align-items:center;gap:2px;margin-bottom:8px;padding-left:8px;background:var(--vs-hover);border-radius:12px;font-size:12px}
.vs-shell .vs-moment span{flex:1;overflow-wrap:anywhere}
.vs-shell .vs-moment button{font-size:12px;padding:6px;flex:none;min-height:36px}
.vs-shell .vs-moment button:last-child{font-size:18px;width:36px}
.vs-moment-layer{position:absolute;inset:0 0 calc(52px + var(--vg-safe,0px));z-index:2;cursor:crosshair}
.vs-mark{position:absolute;width:32px;height:32px;border:2px solid #fff;border-radius:50%;transform:translate(-50%,-50%);box-shadow:0 0 0 2px #171820aa,inset 0 0 0 2px #171820aa}
.vs-moment-tip{position:absolute;z-index:3;bottom:calc(68px + var(--vg-safe,0px));padding-left:14px;color:#fff;background:#191c24ed;border-radius:20px;font-size:13px;pointer-events:none}
.vs-moment-tip button{pointer-events:auto}
.vs-stage .vs-dock .vs-here,.vs-stage .vs-dock .vs-here:enabled:hover{background:#fff;color:#191c24;font-weight:600;white-space:nowrap}
.vs-stage .vs-stage-iframe:focus{outline:none}
.vs-stage .vs-stage-iframe:focus-visible{outline:1px solid #ffffff42;outline-offset:-1px}
.vs-dock,.vs-compare:not(:empty),.vs-hint:not(:empty),.vs-pending{position:absolute;display:flex;align-items:center;justify-content:center;flex-wrap:wrap;bottom:calc(12px + var(--vg-safe,0px));padding:0 8px;background:#1c1e24ae;backdrop-filter:blur(24px) saturate(180%);box-shadow:inset 0 0 0 1px #ffffff26,0 4px 24px #0002;border-radius:24px;z-index:2;max-width:96%}
.vs-dock button{font-size:13px;height:44px;padding:0 12px;color:#fffd}
.vs-pending,.vs-hint:not(:empty){bottom:auto;top:24px;border-radius:14px;padding:8px 14px}
.vs-stage-status:not(:empty){position:absolute;top:16px;left:18px;max-width:90%;padding:6px 13px;border-radius:20px;background:#191c24db;color:#fff;font-size:12px;font-weight:500;pointer-events:none;z-index:1}
.vs-compare:not(:empty)~.vs-dock,.vs-pending:not([hidden])~.vs-stage-status{display:none}
.vs-stage .vs-compare:not(:empty){bottom:calc(4px + var(--vg-safe,0px));padding-inline:6px;background:#292c34ed;font-size:13px;gap:6px;white-space:nowrap;flex-wrap:nowrap}
.vs-stage .vs-compare .vs-btn{position:relative;color:#fff;min-height:36px;min-width:40px;margin-block:4px;padding-inline:10px;border-radius:20px}
.vs-stage .vs-compare .vs-btn:after{content:"";position:absolute;inset:-4px -2px}
.vs-stage .vs-compare .vs-btn[aria-pressed=false]{color:rgba(255,255,255,0.62)}
.vs-stage .vs-compare .vs-btn[aria-pressed=true]{background:rgba(255,255,255,0.18);color:white;font-weight:600}
.vs-stage .vs-compare .vs-btn[data-keep]{color:#16171b;background:#fff;font-weight:600;padding-inline:14px}
.vs-stage .vs-dock button{border-radius:22px}
@media(hover:hover) and (pointer:fine){
  .vs-stage .vs-compare .vs-btn:not([data-keep],[aria-pressed=true]):hover,.vs-stage .vs-dock button:not(.vs-here):hover{color:#fff;background:#ffffff1f}
}
.vs-hint:not(:empty){top:auto;bottom:92px}
.vs-stage .vs-dock{bottom:calc(8px + var(--vg-safe,0px));background:rgba(40,42,49,.8);box-shadow:inset 0 1px #ffffff20,0 4px 18px #0003}
.vs-expanded{position:fixed;inset:0;z-index:80}
.vs-empty{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;padding:24px;gap:12px;overflow:auto;text-align:center;color:var(--vs-muted);overflow-wrap:anywhere}
.vs-empty>*{max-width:100%;flex:none}
.vs-shell .vs-empty p:first-child{margin-top:auto}
.vs-empty:after{content:"";margin-bottom:auto}
.vs-stage-question{width:min(100%,440px);font-size:20px;font-weight:550;line-height:1.45;color:var(--vs-text);white-space:pre-wrap;text-wrap:balance}
.vs-empty .vs-primary{min-height:44px;margin-top:8px;padding-inline:20px;border-radius:12px}
.vs-popover,.vs-dialog{background:var(--vs-glass);color:var(--vs-text);backdrop-filter:blur(24px) saturate(180%);box-shadow:inset 0 0 0 1px var(--vs-highlight),0 18px 60px #0004;border-radius:18px;border:0}
.vs-popover{position:fixed;z-index:55;padding:8px;width:min(312px,calc(100vw - 16px));max-height:calc(100dvh - 72px);overflow:auto}
.vs-history{right:16px;top:50px;width:224px}
.vs-history .vs-btn{display:block;width:100%;text-align:left}
.vs-popover .vs-model-option{display:block;text-align:left;width:100%;border-radius:10px;padding:8px 12px}
.vs-model-option:hover,.vs-model-option[aria-selected=true]{background:var(--vs-hover)}
.vs-popover:not(.vs-history){overscroll-behavior:contain;scrollbar-width:thin;overflow-wrap:anywhere}
.vs-popover .vs-effort-heading{padding:12px 12px 6px;font-size:13px;font-weight:600}
.vs-model-efforts{display:flex;flex-wrap:wrap;gap:4px}
.vs-model-efforts .vs-btn{flex:1;font-size:13px;min-height:44px;padding-inline:8px}
.vs-model-efforts .vs-btn[aria-pressed=false]{color:var(--vs-muted)}
@media(max-height:480px) and (min-width:701px){
  .vs-popover .vs-model-option{min-height:34px;padding-block:5px}
  .vs-model-option:enabled .vs-template-desc{display:none}
  .vs-popover .vs-effort-heading{padding-block:4px 2px}
}
.vs-dialog{padding:28px;width:min(420px,calc(100vw - 32px));max-height:90dvh}
.vs-dialog::backdrop{background:#0007;backdrop-filter:blur(5px)}
.vs-dialog p,.vs-share{display:block;margin:12px 0;color:var(--vs-muted);overflow-wrap:anywhere}
.vs-dialog h2{font-size:20px;line-height:1.3;padding-right:40px}
.vs-dialog .vs-close{position:absolute;right:12px;top:16px;font-size:24px;line-height:1;width:44px;height:44px;color:var(--vs-muted);border-radius:50%}
.vs-dialog .vs-close:hover{color:var(--vs-text);background:var(--vs-hover)}
.vs-dialog .vs-btn{background:var(--vs-highlight)}
.vs-dialog-actions,.vs-share-row{display:flex;align-items:center;justify-content:flex-end;gap:12px;margin-top:20px}
.vs-dialog .vs-share-row{justify-content:space-between;margin:0 0 16px}
.vs-dialog .vs-share{font-size:13px;line-height:1.5;color:var(--vs-text);user-select:all}
.vs-dialog .vs-share:focus-visible,.vs-dialog .vs-share:hover{text-decoration:underline}
.vs-share-row .vs-btn{flex:none;font-size:13px}
.vs-dialog .vs-link-btn{color:var(--vs-text);min-height:40px;padding-inline:0;font-weight:500}
.vs-dialog .vs-link-btn:hover{text-decoration:underline}
.vs-dialog .vs-primary:focus-visible,.vs-dialog .vs-close:focus-visible{outline:2px solid var(--vs-muted)}
.vs-publish img{width:100%;object-fit:cover;aspect-ratio:16/9;display:block;border-radius:10px}
.vs-publish .vs-primary{width:100%;margin-top:12px;min-height:44px}
.vs-publish-remix{display:flex;align-items:center;justify-content:space-between;gap:18px;min-height:44px;padding:10px 0;cursor:pointer;font-weight:600}
.vs-publish-remix small{margin-top:3px;line-height:1.45;color:color-mix(in srgb,var(--vs-muted) 70%,var(--vs-text))}
.vs-publish-remix input{appearance:none;flex:none;margin:0;width:46px;height:44px;border:0;background:none;cursor:pointer;padding:8px 0}
.vs-publish-remix input:before,.vs-publish-remix input:after{content:"";display:block;border-radius:20px}
.vs-publish-remix input:before{height:28px;background:#717178}
.vs-publish-remix input:after{width:22px;height:22px;margin:-25px 3px 0;background:white;box-shadow:0 1px 4px #0003}
.vs-publish-remix input:checked:before{background:#30b75a}
.vs-publish-remix input:checked:after{transform:translateX(18px)}
@media(prefers-reduced-motion:no-preference){
  .vs-publish-remix input:after{transition:transform .16s ease-out}
}
@media(max-width:1100px){
  .vs-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .vs-left .vs-title-input{max-width:115px}
  .vs-history-btn{font-size:12px!important}
}
@media(max-width:900px){
  .vs-shell[data-home=true][data-rail=open] .vs-workspace{margin-left:0}
  .vs-shell[data-home=true][data-rail=open] .vs-scrim{display:block}
  .vs-rail .vs-archive{opacity:1}
  .vs-workspace{grid-template-columns:minmax(304px,42%) minmax(0,1fr)}
  .vs-workspace[data-home=true] .vs-chat{padding-inline:28px}
  .vs-left,.vs-actions{gap:6px}
  .vs-stream{padding:20px}
  .vs-dock button{padding:0 8px}
  .vs-meta{display:none}
}
@media(max-width:700px){
  /* A hidden iframe must keep its viewport while the game initializes behind Chat. */
  .vs-workspace[data-home=false]{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
  .vs-workspace[data-home=false] :is(.vs-chat,.vs-stage){grid-area:1/1}
  .vs-tabs{display:flex;justify-content:center;gap:4px;height:44px;flex:none;order:-1}
  .vs-tabs .vs-btn{font-size:13px;padding:7px 13px}
  .vs-tabs [aria-description][aria-pressed=false]{position:relative}
  .vs-tabs [aria-description][aria-pressed=false]:after{content:"";position:absolute;top:9px;right:5px;width:6px;height:6px;background:var(--vs-text);border-radius:50%}
  .vs-actions .vs-history-btn{display:none}
  .vs-shell[data-tab=chat] .vs-stage,.vs-shell[data-tab=play] .vs-chat{visibility:hidden;pointer-events:none}
  .vs-workspace[data-home=true] .vs-chat{padding:52px 18px 64px}
  .vs-workspace h1{font-size:clamp(23px,6.6vw,30px);margin-bottom:24px}
  .vs-workspace[data-home=true] .vs-composer{padding:14px}
  .vs-remix-banner{padding:13px}
  .vs-workspace[data-home=true] textarea{height:94px}
  .vs-composer{margin:12px 14px max(14px,env(safe-area-inset-bottom))}
  .vs-workspace[data-home=false] .vs-composer textarea{font-size:16px;height:50px}
  .vs-workspace[data-home=false] .vs-bar{gap:12px}
  .vs-workspace[data-home=false] .vs-bar .vs-primary{position:relative}
  .vs-workspace[data-home=false] .vs-bar .vs-primary:after{content:"";position:absolute;inset:-8px}
  .vs-bar{gap:5px}
  .vs-bar .vs-primary{font-size:13px;padding:8px 12px}
  .vs-engines .vs-btn{width:34px;font-size:13px}
  .vs-bar .vs-model-btn{font-size:12px}
  .vs-grid{gap:24px 14px}
  .vs-gallery{margin-top:40px}
  .vs-gallery h2{font-size:15px}
  .vs-tile strong{font-size:14px}
  .vs-tile small{font-size:12px}
  .vs-art{border-radius:10px}
  .vs-stage .vs-dock{bottom:calc(4px + var(--vg-safe,0px));padding-inline:4px;flex-wrap:nowrap}
  .vs-dock button{padding-inline:8px;font-size:12px;min-width:44px;white-space:nowrap}
  .vs-stage .vs-dock:has(.vs-here:not([hidden])) button:not(.vs-here){font-size:0;display:block;width:44px}
  .vs-stage .vs-dock:has(.vs-here:not([hidden])) button:not(.vs-here)::first-letter{font-size:17px}
  .vs-dialog{padding:24px 20px}
  .vs-dialog .vs-close{top:14px;right:8px}
  .vs-dialog .vs-btn,.vs-dialog .vs-primary{min-height:44px}

  .vs-actions .vs-publish-btn{padding:6px 8px;font-size:12px}
  .vs-left:has(input:not([hidden])) .vs-toggle{display:none}
  .vs-left .vs-title-input{width:58px;min-width:0;font-size:13px}
  .vs-left .vs-toggle{width:24px}
  .vs-left .vs-title-input:focus{position:fixed;inset:4px 8px auto;background:var(--vs-rail);border-radius:8px;z-index:50;max-width:none;width:calc(100vw - 16px)!important;padding:10px 16px;font-size:16px}
  .vs-stream{padding:14px 18px}
}
@media(max-width:640px){
  .vg-nav[data-compact] .vs-left{flex:1;gap:4px}
  .vg-nav[data-compact] .vs-left .vs-toggle{display:grid;width:44px}
  .vg-nav[data-compact] .vs-toggle:before{width:18px;height:14px;box-shadow:none;border-radius:0;background:linear-gradient(currentColor 0 1.5px,transparent 1.5px 6px,currentColor 6px 7.5px,transparent 7.5px 12px,currentColor 12px)}
  .vg-nav[data-compact] .vs-title-input:not(:focus){flex:1;min-width:0;max-width:none;width:100%;height:44px;font-size:15px}
  .vg-nav[data-compact] .vs-publish-btn{position:relative;min-width:60px;min-height:34px;padding:0 14px;font-size:14px}
  .vg-nav[data-compact] .vs-publish-btn:after{content:"";position:absolute;inset:-5px 0}
  .vs-tabs .vs-btn{min-height:44px;background:none;font-size:14px;color:var(--vs-muted);padding:0 16px}
  .vs-tabs [aria-pressed=true]{color:var(--vs-text);box-shadow:inset 0 -2px;border-radius:0}
  body:has(.vg-nav[data-compact]) .vs-tabs button:first-child{display:none}
}
@media(max-width:420px){
  .vs-actions .vs-history-btn{display:none}
  .vs-rail{padding:18px}
  .vs-stage-status:not(:empty){top:14px;left:16px}
  .vs-stage .vs-compare .vs-btn{padding:3px 6px;white-space:normal;line-height:1.15}
  .vs-stage .vs-compare .vs-btn[data-keep]{padding-inline:9px}
  .vs-stage .vs-compare .vs-btn[data-preview-revision]{flex-shrink:0}
}
@media(max-width:360px){
  .vs-workspace[data-home=true] .vs-chat{padding-inline:12px}
  .vs-workspace[data-home=true] .vs-composer{padding-inline:10px}
}
@media(prefers-reduced-motion:reduce){.vs-shell *{transition:none!important}}
`;
