const BASE_STYLES = `
:root{
  --c-bg:#0B0C0F;
  --c-bar:rgba(14,15,19,0.86);
  --c-glass:rgba(28,30,38,0.86);
  --c-text:rgba(255,255,255,0.93);
  --c-text-2:rgba(255,255,255,0.54);
  --c-text-3:rgba(255,255,255,0.34);
  --c-line:rgba(255,255,255,0.065);
  --c-rose:#FF453A;
  --c-green:#30D158;
  --c-ease:cubic-bezier(0.22,1,0.36,1);
}
*,*::before,*::after{box-sizing:border-box}
html{color-scheme:dark;background:var(--vg-bg,var(--c-bg))}
body{
  margin:0;
  min-height:100vh;
  background:var(--vg-bg,var(--c-bg));
  color:var(--c-text);
  font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text","PingFang SC",sans-serif;
  -webkit-font-smoothing:antialiased;
  -moz-osx-font-smoothing:grayscale;
  line-height:1.45;
}
a{color:inherit;text-decoration:none}
button,input,select,textarea{font:inherit;color:inherit}
[hidden]{display:none !important}
.pm-wrap{max-width:1400px;margin:0 auto;padding:0 32px}

/* Minimalist 52px Apple Craft Top Bar */
.pm-nav{
  position:sticky;
  top:0;
  z-index:30;
  background:var(--c-bar);
  backdrop-filter:blur(20px) saturate(180%);
  -webkit-backdrop-filter:blur(20px) saturate(180%);
  border-bottom:1px solid var(--c-line);
}
/* Sign-In Trigger & 28px Titanium Avatar */
.pm-signin-btn{
  appearance:none;
  border:none;
  height:28px;
  padding:0 13px;
  border-radius:999px;
  background:rgba(255,255,255,0.08);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.12);
  color:rgba(255,255,255,0.9);
  font-size:12.5px;
  font-weight:500;
  letter-spacing:-0.01em;
  cursor:pointer;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  transition:background 160ms ease,color 160ms ease,box-shadow 160ms ease;
}
.pm-signin-btn:hover{
  background:rgba(255,255,255,0.14);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.2);
  color:#fff;
}
.pm-avatar-trigger{
  appearance:none;
  border:none;
  padding:0;
  width:28px;
  height:28px;
  border-radius:50%;
  background:linear-gradient(145deg,#323642,#1e2129);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.15);
  color:rgba(255,255,255,0.92);
  font-size:11px;
  font-weight:600;
  letter-spacing:-0.01em;
  cursor:pointer;
  overflow:hidden;
  display:inline-grid;
  place-items:center;
  position:relative;
  transition:transform 160ms var(--c-ease),box-shadow 160ms ease;
}
.pm-avatar-trigger:hover,.pm-avatar-trigger[aria-expanded="true"]{
  transform:scale(1.05);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.3);
}
.pm-avatar-trigger img{
  width:100%;
  height:100%;
  object-fit:cover;
  display:block;
}
.pm-avatar-trigger::after{
  content:"";
  position:absolute;
  inset:0;
  border-radius:50%;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.15);
  pointer-events:none;
}

/* Frosted macOS Popovers (Account Menu, Login Sheet, Ghost Filter Dropdowns) */
.pm-popover-wrap{position:relative;display:inline-flex;align-items:center}
.pm-popover{
  position:absolute;
  top:calc(100% + 9px);
  right:0;
  min-width:214px;
  max-width:calc(100vw - 24px);
  background:var(--c-glass);
  backdrop-filter:blur(24px) saturate(180%);
  -webkit-backdrop-filter:blur(24px) saturate(180%);
  border-radius:12px;
  padding:6px;
  box-shadow:0 18px 44px rgba(0,0,0,0.6),inset 0 0 0 1px rgba(255,255,255,0.12);
  z-index:45;
  transform-origin:top right;
}
.pm-pop-head{
  padding:8px 10px 9px;
  border-bottom:1px solid rgba(255,255,255,0.07);
  margin-bottom:4px;
}
.pm-pop-name{
  font-size:12.5px;
  font-weight:600;
  color:#fff;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-pop-sub{
  font-size:11px;
  color:var(--c-text-3);
  margin-top:2px;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-pop-item{
  width:100%;
  appearance:none;
  border:none;
  background:transparent;
  color:rgba(255,255,255,0.84);
  font-size:12.5px;
  font-weight:500;
  text-align:left;
  padding:7px 10px;
  border-radius:7px;
  cursor:pointer;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  transition:background 140ms ease,color 140ms ease;
}
.pm-pop-item:hover{background:rgba(255,255,255,0.09);color:#fff}
.pm-pop-sep{height:1px;background:rgba(255,255,255,0.07);margin:4px 6px}
.pm-pop-muted{color:rgba(255,255,255,0.52)}
.pm-pop-muted:hover{color:rgba(255,255,255,0.9)}
.pm-pop-cta{
  width:100%;
  display:flex;
  align-items:center;
  justify-content:center;
  gap:8px;
  padding:8px 12px;
  border-radius:8px;
  background:rgba(255,255,255,0.92);
  color:#0B0C0F;
  font-size:12.5px;
  font-weight:600;
  letter-spacing:-0.01em;
  margin-top:4px;
  transition:background 150ms ease,transform 150ms ease;
}
.pm-pop-cta:hover{background:#fff}
.pm-pop-foot{
  padding:8px 10px 4px;
  font-size:11px;
  line-height:1.45;
  color:var(--c-text-3);
}

.pm-v-div{
  width:1px;
  height:14px;
  background:rgba(255,255,255,0.10);
  flex-shrink:0;
}
@media (max-width:820px){.pm-wrap{padding:0 20px}}
@media (max-width:540px){.pm-wrap{padding:0 16px}}
`;

export const SHARED_STYLES: string = BASE_STYLES + `
.pm-mini-av{
  width:16px;
  height:16px;
  border-radius:50%;
  object-fit:cover;
  flex:0 0 16px;
  background:rgba(255,255,255,0.11);
}
.pm-avatar-fallback{
  width:16px;
  height:16px;
  border-radius:50%;
  flex:0 0 16px;
  background:rgba(255,255,255,0.11);
  color:rgba(255,255,255,0.78);
  font-size:9px;
  font-weight:600;
  display:inline-grid;
  place-items:center;
  letter-spacing:-0.02em;
}
.pm-like-btn{
  appearance:none;
  border:none;
  background:transparent;
  color:inherit;
  display:inline-flex;
  align-items:center;
  gap:3.5px;
  padding:2px 4px;
  margin:-2px -4px;
  border-radius:6px;
  font-size:12px;
  font-variant-numeric:tabular-nums;
  cursor:pointer;
  transition:color 150ms ease,transform 150ms ease,background 150ms ease;
}
.pm-like-btn:hover{color:rgba(255,255,255,0.84)}
.pm-like-btn:active{transform:scale(1.18)}
.pm-like-btn.is-liked{color:var(--c-rose)}
.pm-like-btn.is-liked .pm-heart-svg{fill:currentColor}
.pm-like-btn[data-pending="true"]{opacity:0.6;cursor:wait}
.pm-like-icon{display:inline-flex;align-items:center}

/* Pagination / Quiet Action Button */
.pm-btn{
  appearance:none;
  border:none;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:7px;
  height:34px;
  padding:0 15px;
  border-radius:9px;
  background:rgba(255,255,255,0.075);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.11);
  color:var(--c-text);
  font-size:13px;
  font-weight:500;
  cursor:pointer;
  transition:background 150ms ease,color 150ms ease,box-shadow 150ms ease;
}
.pm-btn:hover{background:rgba(255,255,255,0.13);color:#fff}
.pm-btn.primary{
  background:rgba(255,255,255,0.92);
  box-shadow:none;
  color:#0B0C0F;
  font-weight:600;
}
.pm-btn.primary:hover{background:#fff}
.pm-btn.danger{
  background:rgba(255,69,58,0.16);
  box-shadow:inset 0 0 0 1px rgba(255,69,58,0.34);
  color:#FF8B84;
}
.pm-btn.danger:hover{background:rgba(255,69,58,0.24);color:#FFB3AE}

/* Cinema-Grade Independent Play Page (/g/:id) */
.pm-play-nav{
  background:rgba(11,12,15,0.88);
}
.pm-play-nav-in{
  height:48px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:6px;
}
.pm-play-left{
  display:flex;
  align-items:center;
  gap:12px;
  min-width:0;
  margin-right:auto;
  padding-right:10px;
}
.pm-play-auth{
  display:inline-flex;
  align-items:center;
  flex-shrink:0;
}
.pm-back-link{
  display:inline-flex;
  align-items:center;
  gap:5px;
  padding:5px 9px 5px 6px;
  margin-left:-6px;
  border-radius:7px;
  color:var(--c-text-2);
  font-size:12.5px;
  font-weight:500;
  flex-shrink:0;
  transition:background 150ms ease,color 150ms ease;
}
.pm-back-link:hover{background:rgba(255,255,255,0.06);color:#fff}
.pm-play-heading{min-width:0}
.pm-title-row{
  display:flex;
  align-items:baseline;
  gap:9px;
  min-width:0;
}
.pm-play-title{
  margin:0;
  font-size:14px;
  font-weight:600;
  letter-spacing:-0.015em;
  color:var(--c-text);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-play-by{
  font-size:12px;
  color:var(--c-text-3);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  flex-shrink:0;
  max-width:min(32ch,30vw);
}
.pm-play-actions{
  display:flex;
  align-items:center;
  gap:6px;
  flex-shrink:0;
}
.pm-play-stat{
  display:inline-flex;
  align-items:center;
  gap:4.5px;
  padding:0 8px;
  height:28px;
  font-size:12px;
  color:var(--c-text-2);
  font-variant-numeric:tabular-nums;
}
.pm-play-act{
  appearance:none;
  border:none;
  height:28px;
  padding:0 10px;
  border-radius:7px;
  background:rgba(255,255,255,0.06);
  color:rgba(255,255,255,0.84);
  font-size:12px;
  font-weight:500;
  display:inline-flex;
  align-items:center;
  gap:5px;
  cursor:pointer;
  white-space:nowrap;
  transition:background 150ms ease,color 150ms ease;
}
.pm-play-act:hover{background:rgba(255,255,255,0.12);color:#fff}
.pm-play-act.pm-like-btn{margin:0;padding:0 10px;border-radius:7px}
.pm-play-act.pm-like-btn.is-liked{background:rgba(255,69,58,0.14);color:var(--c-rose)}
.pm-play-act.pm-unpublish{background:transparent;color:var(--c-text-2)}
.pm-play-act.pm-unpublish:hover{background:rgba(255,69,58,0.12);color:#FF7B73}
.pm-play-act.pm-play-report{background:transparent;color:var(--c-text-2)}
.pm-play-act.pm-play-report:hover{background:rgba(255,69,58,0.12);color:#FF7B73}

.pm-play-main{
  padding:20px 0 44px;
}
.pm-cinema-stage{
  width:min(100%,1280px,calc((100vh - 136px) * 16 / 9));
  aspect-ratio:16/9;
  margin:0 auto;
  border-radius:14px;
  overflow:hidden;
  position:relative;
  background:#050608;
  box-shadow:0 28px 80px rgba(0,0,0,0.72),inset 0 0 0 1px rgba(255,255,255,0.08);
}
.pm-cinema-stage::after{
  content:"";
  position:absolute;
  inset:0;
  border-radius:inherit;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.08);
  pointer-events:none;
}
.pm-stage-frame{
  display:block;
  width:100%;
  height:100%;
  border:0;
  background:#000;
}
.pm-cinema-meta{
  width:min(100%,1280px,calc((100vh - 136px) * 16 / 9));
  margin:18px auto 0;
  padding-top:16px;
  border-top:1px solid var(--c-line);
  display:flex;
  flex-wrap:wrap;
  align-items:flex-start;
  justify-content:space-between;
  gap:14px 28px;
}
.pm-cinema-meta-left{
  display:flex;
  flex-direction:column;
  gap:8px;
  min-width:0;
  flex:1 1 420px;
}
.pm-cinema-creator{
  display:inline-flex;
  align-items:center;
  gap:8px;
  font-size:13px;
  color:var(--c-text-2);
}
.pm-cinema-creator .pm-mini-av,.pm-cinema-creator .pm-avatar-fallback{
  width:22px;
  height:22px;
  flex:0 0 22px;
  font-size:10px;
}
.pm-cinema-creator strong{color:var(--c-text);font-weight:560}
.pm-cinema-desc{
  margin:0;
  font-size:13.5px;
  line-height:1.6;
  color:rgba(255,255,255,0.68);
  max-width:72ch;
}
.pm-cinema-meta-right{
  display:flex;
  flex-direction:column;
  align-items:flex-end;
  gap:8px;
  flex-shrink:0;
}
.pm-quiet-tags{
  display:flex;
  flex-wrap:wrap;
  justify-content:flex-end;
  gap:8px;
}
.pm-quiet-tag{
  font-size:12px;
  color:var(--c-text-2);
  padding:2px 8px;
  border-radius:6px;
  background:rgba(255,255,255,0.045);
  transition:background 150ms ease,color 150ms ease;
}
.pm-quiet-tag:hover{background:rgba(255,255,255,0.1);color:#fff}
.pm-cinema-release-id{
  font-size:11.5px;
  color:var(--c-text-3);
  font-variant-numeric:tabular-nums;
}
.pm-rev-pill{
  display:inline-flex;
  align-items:center;
  height:18px;
  padding:0 6px;
  border-radius:5px;
  background:rgba(255,255,255,0.065);
  color:rgba(255,255,255,0.68);
  font-size:11px;
  font-weight:550;
  font-variant-numeric:tabular-nums;
  letter-spacing:-0.01em;
  flex-shrink:0;
}
.pm-remix-pill{
  display:inline-flex;
  align-items:center;
  gap:5px;
  height:20px;
  padding:0 8px;
  border-radius:999px;
  background:rgba(48,209,88,0.10);
  color:rgba(140,240,166,0.92);
  font-size:11px;
  font-weight:550;
  letter-spacing:-0.01em;
  flex-shrink:0;
}
.pm-remix-dot{
  width:5px;
  height:5px;
  border-radius:50%;
  background:var(--c-green);
  flex-shrink:0;
}
.pm-cinema-links{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:flex-end;
  gap:8px;
  font-size:11.5px;
  color:var(--c-text-3);
  font-variant-numeric:tabular-nums;
}
.pm-inline-copy{
  appearance:none;
  border:none;
  background:transparent;
  padding:2px 6px;
  border-radius:6px;
  color:var(--c-text-2);
  font-size:11.5px;
  cursor:pointer;
  display:inline-flex;
  align-items:center;
  gap:4px;
  transition:background 140ms ease,color 140ms ease;
}
.pm-inline-copy:hover{background:rgba(255,255,255,0.07);color:#fff}
.pm-stable-slug-link{
  color:rgba(255,255,255,0.62);
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:11.5px;
  transition:color 140ms ease;
}
.pm-stable-slug-link:hover{color:#fff}

@media (max-width:820px){
  .pm-play-nav-in{height:auto;min-height:48px;padding:8px 0;flex-wrap:wrap;gap:8px 12px}
  .pm-play-by{display:none}
  .pm-play-actions{flex-wrap:wrap;flex-shrink:1}
  .pm-cinema-stage,.pm-cinema-meta{width:100%}
  .pm-cinema-meta-right{align-items:flex-start}
  .pm-quiet-tags{justify-content:flex-start}
}

/* macOS Frosted-Glass Modals, Auth & Empty States */
.pm-modal-backdrop{
  position:fixed;
  inset:0;
  background:rgba(5,6,9,0.72);
  backdrop-filter:blur(18px);
  -webkit-backdrop-filter:blur(18px);
  display:grid;
  place-items:center;
  padding:20px;
  z-index:60;
}
.pm-modal{
  max-width:440px;
  max-height:calc(100dvh - 40px);
  width:100%;
  overflow:auto;
  background:rgba(28,30,38,0.88);
  backdrop-filter:blur(28px) saturate(180%);
  -webkit-backdrop-filter:blur(28px) saturate(180%);
  border-radius:16px;
  padding:22px 24px;
  display:flex;
  flex-direction:column;
  gap:14px;
  box-shadow:0 28px 80px rgba(0,0,0,0.68),inset 0 0 0 1px rgba(255,255,255,0.12);
}
dialog.pm-modal{width:min(440px,calc(100% - 32px));color:var(--c-text);border:none}
dialog.pm-modal:not([open]){display:none}
dialog.pm-modal::backdrop{background:rgba(5,6,9,0.72);backdrop-filter:blur(12px)}
.pm-unpublish-name{margin:0;overflow-wrap:anywhere;font-size:15px;font-weight:550}
.pm-unpublish-scope{display:flex;align-items:center;gap:8px;font-size:14px;cursor:pointer}
.pm-unpublish-scope input{margin:0;width:17px;height:17px;accent-color:#ddd}
.pm-unpublish-actions{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}
.pm-unpublish-actions :disabled{opacity:0.55;cursor:wait}
@media (pointer:coarse){
  .pm-unpublish-actions .pm-btn,.pm-unpublish-scope{min-height:44px}
}
.pm-modal-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
}
.pm-modal-head h2{margin:0;font-size:16px;font-weight:600;letter-spacing:-0.015em}
.pm-icon-close{
  appearance:none;
  border:none;
  width:28px;
  height:28px;
  border-radius:50%;
  background:rgba(255,255,255,0.07);
  color:var(--c-text-2);
  display:inline-grid;
  place-items:center;
  font-size:13px;
  cursor:pointer;
  transition:background 140ms ease,color 140ms ease;
}
.pm-icon-close:hover{background:rgba(255,255,255,0.14);color:#fff}
.pm-modal-note{margin:0;font-size:12.5px;line-height:1.5;color:var(--c-text-2)}
.pm-field{display:flex;flex-direction:column;gap:6px;font-size:12.5px;color:rgba(255,255,255,0.78)}
.pm-input,.pm-select,.pm-textarea{
  width:100%;
  background:rgba(255,255,255,0.055);
  border:none;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.10);
  border-radius:9px;
  color:#fff;
  padding:9px 11px;
  font-size:13px;
  outline:none;
  transition:background 150ms ease,box-shadow 150ms ease;
}
.pm-input:focus,.pm-select:focus,.pm-textarea:focus{
  background:rgba(255,255,255,0.08);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.28);
}
.pm-select-wrap{position:relative;display:block}
.pm-select{appearance:none;-webkit-appearance:none;padding-right:32px;cursor:pointer}
.pm-select-chev{position:absolute;right:11px;top:50%;transform:translateY(-50%);pointer-events:none;color:var(--c-text-2)}
.pm-select option{background:#181A22;color:#fff}
.pm-textarea{resize:vertical;min-height:82px}
.pm-form-stack{display:flex;flex-direction:column;gap:12px}

.pm-status{
  font-size:12.5px;
  padding:10px 12px;
  border-radius:9px;
  background:rgba(48,209,88,0.12);
  box-shadow:inset 0 0 0 1px rgba(48,209,88,0.28);
  color:#8CF0A6;
}
.pm-status[data-state="error"]{
  background:rgba(255,69,58,0.12);
  box-shadow:inset 0 0 0 1px rgba(255,69,58,0.32);
  color:#FF9C96;
}
`;

export const AUTH_AND_EMPTY_STYLES: string = `
.pm-auth-card{
  max-width:440px;
  margin:56px auto;
  background:rgba(22,24,31,0.88);
  backdrop-filter:blur(24px) saturate(180%);
  -webkit-backdrop-filter:blur(24px) saturate(180%);
  border-radius:16px;
  padding:26px;
  display:flex;
  flex-direction:column;
  gap:14px;
  box-shadow:0 24px 64px rgba(0,0,0,0.55),inset 0 0 0 1px rgba(255,255,255,0.10);
}
.pm-auth-card h1{margin:0;font-size:20px;font-weight:600;letter-spacing:-0.02em}
.pm-auth-card p{margin:0;color:var(--c-text-2);font-size:13.5px;line-height:1.55}
.pm-divider{display:flex;align-items:center;gap:10px;color:var(--c-text-3);font-size:12px}
.pm-divider::before,.pm-divider::after{content:"";flex:1;height:1px;background:var(--c-line)}
.pm-code-box{
  background:#090A0D;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.10);
  border-radius:10px;
  padding:12px;
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:13px;
  word-break:break-all;
  color:#8CF0A6;
}

.pm-empty{
  padding:72px 24px;
  text-align:center;
  display:flex;
  flex-direction:column;
  align-items:center;
  gap:10px;
}
.pm-empty h2{margin:0;color:var(--c-text);font-size:16px;font-weight:600;letter-spacing:-0.015em}
.pm-empty p{margin:0;max-width:420px;color:var(--c-text-2);font-size:13.5px;line-height:1.55}
.pm-empty-actions{display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:8px}
`;

export const TOAST_STYLES: string = `
.pm-toast{
  position:fixed;
  left:50%;
  bottom:24px;
  transform:translateX(-50%);
  padding:9px 16px;
  border-radius:999px;
  background:rgba(28,30,38,0.92);
  backdrop-filter:blur(20px) saturate(180%);
  -webkit-backdrop-filter:blur(20px) saturate(180%);
  box-shadow:0 14px 36px rgba(0,0,0,0.58),inset 0 0 0 1px rgba(255,255,255,0.12);
  color:var(--c-text);
  font-size:12.5px;
  font-weight:500;
  z-index:70;
}
.pm-toast[data-state="error"]{
  box-shadow:0 14px 36px rgba(0,0,0,0.58),inset 0 0 0 1px rgba(255,69,58,0.42);
  color:#FF9C96;
}
`;

const PLAY_SHELL_STYLES = `
@media(min-width:821px){
  .pm-play-nav:has(.pm-remix-action,.pm-attribution-bar) .pm-play-nav-in{height:54px}
}
.pm-page-play{--c-text-2:#b0b2bc;--c-text-3:#a3a5af}
.pm-play-nav:has(.pm-remix-action){position:relative;border:0;box-shadow:inset 0 -1px var(--c-line)}
.pm-play-nav:has(.pm-remix-action,.pm-attribution-bar) .pm-play-by{color:#a9abb2;flex-shrink:1}
.pm-attribution-bar{
  display:flex;align-items:center;gap:4px;max-width:100%;width:fit-content;
  color:#bec1cb;font-size:12px;line-height:1.5;
}
.pm-attribution-bar:hover{color:white;text-decoration:underline}
.pm-attribution-text,.pm-source-author{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pm-source-author{flex-shrink:3}
.pm-remix-action{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;
  height:30px;padding:0 12px;border-radius:999px;background:#f5f5f7;color:#111216;
  font-size:13px;font-weight:600;white-space:nowrap;touch-action:manipulation;
}
.pm-remix-action:hover{background:#dedee3}
.pm-remix-action:focus-visible{outline:3px solid #75baff;outline-offset:3px}
@media(max-width:1120px){
  .pm-play-actions:has(.pm-remix-action) :is(.pm-play-reload,.pm-play-report,.pm-unpublish){display:none}
  .pm-play-actions:has(.pm-remix-action) .pm-play-more-btn{display:inline-flex}
  .pm-source-author,.pm-play-nav:has(.pm-remix-action) .pm-play-by{display:none}
}
.pm-reveal{
  position:absolute;inset:0;isolation:isolate;z-index:1;
  display:flex;flex-direction:column;justify-content:flex-end;align-items:flex-start;
  padding:clamp(20px,4vw,48px);overflow:hidden;
  background:linear-gradient(135deg,#292b30,#111216);color:white;
  transition:opacity 180ms ease,visibility 180ms;
}
.pm-reveal img,.pm-reveal::before{position:absolute;inset:0;width:100%;height:100%;z-index:-1;object-fit:cover}
.pm-reveal::before{content:"";background:linear-gradient(transparent 45%,#000b)}
.pm-reveal img{z-index:-2}
.pm-reveal strong{font-size:clamp(20px,3vw,32px);line-height:1.2;letter-spacing:-.02em;overflow-wrap:anywhere}
.pm-reveal span{color:#fffc;font-size:14px}
.pm-reveal span:not(:empty){margin-top:8px}
.pm-reveal button{margin-top:12px;min-height:44px}
.pm-reveal[data-band]::after{
  content:"";position:absolute;bottom:0;left:0;height:3px;width:28%;border-radius:3px;
  background:linear-gradient(90deg,transparent,#fff 32% 68%,transparent);
  filter:drop-shadow(0 -2px 5px #d6edffbf);
  animation:pm-slide 1.2s ease-in-out infinite alternate;
}
@keyframes pm-slide{from{transform:translateX(0)}to{transform:translateX(257%)}}
.pm-plain{position:absolute;inset:50% auto auto 50%;transform:translate(-50%,-50%)}
.pm-reveal[data-state]~.pm-plain,.pm-stage-frame[data-src]:not([src]){display:none}
noscript .pm-stage-frame{position:absolute;inset:0}
.pm-reveal [data-back]{margin-top:8px}
/* The stage must remain usable even if the external script never runs. */
.pm-reveal:not([data-state]){animation:pm-dismiss 180ms 1.5s forwards}
@keyframes pm-dismiss{to{visibility:hidden;opacity:0}}
.pm-reveal[data-state=done]{opacity:0;visibility:hidden;pointer-events:none}
.pm-reveal[data-state=error]{transition:none}
@media(prefers-reduced-motion:reduce){
  .pm-reveal{transition:none}
  .pm-reveal:not([data-state]){animation-duration:0s}
  .pm-reveal[data-band]::after{animation:none;left:36%}
}
html.pm-fs-open{overflow:hidden;overscroll-behavior:none}
body.pm-fs-open{position:fixed;inset:0;overflow:hidden;overscroll-behavior:none}
.pm-fs-open .pm-play-nav,.pm-fs-open .pm-cinema-meta,.pm-fs-open .pm-landscape-fab{visibility:hidden;pointer-events:none}
.pm-play-more-btn,.pm-landscape-fab{display:none}
.pm-play-menu-pop{
  position:fixed;
  top:calc(env(safe-area-inset-top) + 52px);
  right:max(10px,env(safe-area-inset-right));
  left:auto;
  width:min(248px,calc(100vw - 24px));
  max-height:calc(100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom) - 44px);
  overflow-y:auto;
  z-index:55;
  transform-origin:top right;
}
.pm-play-menu-pop .pm-pop-head{padding:6px 10px 7px;margin-bottom:2px}
.pm-play-menu-pop .pm-pop-item{justify-content:flex-start;gap:9px}
.pm-play-menu-pop .pm-like-btn{margin:0;padding:7px 10px;border-radius:7px;font-size:12.5px}
.pm-play-menu-pop .pm-like-btn .pm-like-count{margin-left:auto;color:var(--c-text-2)}
.pm-play-menu-pop .pm-like-btn.is-liked .pm-like-count{color:var(--c-rose)}
.pm-play-nav{padding:env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left)}
.pm-play-page-main{padding-inline:max(32px,env(safe-area-inset-left)) max(32px,env(safe-area-inset-right))}
.pm-cinema-stage.is-expanded,.pm-cinema-stage.is-native-stage{
  position:fixed;
  inset:0;
  z-index:80;
  width:100%;
  height:100vh;
  height:100svh;
  height:100dvh;
  margin:0;
  border-radius:0;
  aspect-ratio:auto;
  background:#000;
  box-shadow:none;
  display:flex;
  flex-direction:column;
  padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
}
.pm-cinema-stage.is-expanded::after,.pm-cinema-stage.is-native-stage::after{display:none}
.pm-cinema-stage.is-expanded .pm-stage-frame,.pm-cinema-stage.is-native-stage .pm-stage-frame{flex:1 1 0%;min-height:0;height:auto}
.pm-stage-fs-bar{
  position:relative;
  z-index:1;
  flex-shrink:0;
  padding:4px 12px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  background:#0b0c0f;
  border-bottom:1px solid var(--c-line);
}
.pm-stage-fs-title{
  font-size:13.5px;
  font-weight:600;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  min-width:0;
}
.pm-stage-fs-exit{
  appearance:none;
  border:none;
  min-width:44px;
  min-height:44px;
  padding:0 14px;
  border-radius:10px;
  background:rgba(255,255,255,0.14);
  color:#fff;
  font-size:13px;
  font-weight:600;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:6px;
  cursor:pointer;
  flex-shrink:0;
  touch-action:manipulation;
}
.pm-stage-fs-exit:hover{background:rgba(255,255,255,0.22)}

@media (max-width:820px), (max-height:520px) and (orientation:landscape){
  /* The first screen's second row uses the space left by the actual toolbar height. */
  .pm-page-play{
    min-height:0;
    height:100vh;
    height:100svh;
    height:100dvh;
    display:grid;
    grid-template-rows:auto minmax(0,1fr);
    overscroll-behavior:none;
    -webkit-user-select:none;
    user-select:none;
    -webkit-touch-callout:none;
    -webkit-tap-highlight-color:transparent;
    touch-action:manipulation;
  }
  .pm-play-nav{position:relative}
  .pm-play-nav-in{
    height:auto;
    min-height:0;
    padding:6px 10px;
    display:grid;
    grid-template-columns:minmax(0,1fr) auto;
    align-items:center;
    gap:4px 8px;
  }
  .pm-play-left{grid-column:1;grid-row:1;margin:0;padding:0;gap:6px}
  .pm-play-auth{grid-column:2;grid-row:1}
  .pm-v-div,.pm-play-by{display:none}
  .pm-play-actions{
    grid-column:1 / -1;
    grid-row:2;
    flex-wrap:wrap;
    justify-content:space-between;
    gap:4px;
  }
  .pm-play-stat{height:44px;padding:0 4px}
  .pm-remix-action{height:44px;padding:0 14px;font-size:14px}
  .pm-back-link,.pm-signin-btn,.pm-play-act,.pm-play-act.pm-like-btn{
    min-width:44px;
    min-height:44px;
    height:auto;
    padding:0 10px;
    border-radius:10px;
    justify-content:center;
    touch-action:manipulation;
  }
  .pm-back-link{margin-left:0}
  .pm-avatar-trigger,.pm-icon-close{width:44px;height:44px}
  .pm-pop-item,.pm-pop-cta,.pm-btn{min-width:44px;min-height:44px}
  .pm-play-page-main{width:100%;max-width:none;padding:0 0 env(safe-area-inset-bottom)}
  .pm-play-main{height:100%;padding:0}
  .pm-cinema-stage:not(.is-expanded):not(.is-native-stage){
    width:100%;
    aspect-ratio:auto;
    height:100%;
    border-radius:0;
    box-shadow:none;
    padding:0 env(safe-area-inset-right) 0 env(safe-area-inset-left);
  }
  .pm-cinema-stage::after{display:none}
  .pm-cinema-meta{
    width:100%;
    padding:16px max(16px,env(safe-area-inset-right)) calc(28px + env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));
    overflow-wrap:anywhere;
  }
  .pm-cinema-creator{flex-wrap:wrap}
  .pm-cinema-meta-right{align-items:flex-start;max-width:100%;min-width:0}
  .pm-quiet-tags,.pm-cinema-links{justify-content:flex-start}
  .pm-quiet-tag,.pm-inline-copy,.pm-stable-slug-link{
    min-height:44px;
    min-width:44px;
    display:inline-flex;
    align-items:center;
    padding:0 12px;
  }
  .pm-modal-backdrop{
    grid-template-rows:minmax(0,1fr);
    padding:max(16px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(16px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));
  }
  .pm-modal{max-height:100%;overscroll-behavior:contain}
  .pm-input,.pm-select,.pm-textarea{font-size:16px}
  .pm-toast{
    bottom:calc(12px + env(safe-area-inset-bottom));
    max-width:calc(100% - 24px - env(safe-area-inset-left) - env(safe-area-inset-right));
  }

  /* Compact single-row mobile portrait top bar */
  @media (max-width:640px) and (orientation:portrait){
    .pm-play-nav-in{
      display:flex;
      flex-wrap:wrap;
      align-items:center;
      justify-content:space-between;
      gap:4px;
      padding:3px 8px;
    }
    .pm-play-left{flex:1 1 120px;min-width:120px;gap:4px}
    .pm-back-link{padding:0}
    .pm-back-label,.pm-play-heading .pm-rev-pill,.pm-play-stat,.pm-play-copy-btn,.pm-play-reload,.pm-play-report,.pm-play-auth,.pm-play-fs-btn [data-fullscreen-label]{display:none}
    .pm-play-actions{flex:0 1 auto;justify-content:flex-end;gap:4px}
    .pm-play-fs-btn,.pm-play-more-btn,.pm-play-act.pm-unpublish{padding:0}
    .pm-play-act.pm-unpublish span{display:none}
    .pm-play-more-btn{display:inline-flex}
    .pm-play-nav-in:has(.pm-remix-action){padding-block:6px}
    .pm-play-actions:has(.pm-remix-action){gap:8px}
    .pm-play-actions:has(.pm-remix-action) :is(.pm-like-btn,.pm-play-fs-btn){display:none}
    .pm-play-nav:has(.pm-remix-action) .pm-play-left{min-width:0;flex:1}
  }

  /* Immersive mobile landscape: collapse top nav to reclaim 100% viewport height */
  @media (orientation:landscape) and (max-height:520px){
    .pm-page-play{grid-template-rows:minmax(0,1fr)}
    .pm-play-nav{display:none}
    .pm-play-page-main{padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)}
    .pm-landscape-fab{
      position:fixed;
      top:env(safe-area-inset-top);
      left:max(calc(env(safe-area-inset-left) + 228px),31%);
      z-index:48;
      display:inline-flex;
      align-items:flex-start;
      justify-content:center;
      min-width:44px;
      min-height:44px;
      padding:6px 0 0;
      margin:0;
      border:none;
      background:transparent;
      cursor:pointer;
      touch-action:manipulation;
    }
    .pm-landscape-pill{
      height:26px;
      padding:0 10px;
      border-radius:999px;
      background:rgba(14,15,19,0.72);
      backdrop-filter:blur(14px) saturate(160%);
      -webkit-backdrop-filter:blur(14px) saturate(160%);
      box-shadow:0 4px 14px rgba(0,0,0,0.38),inset 0 0 0 1px rgba(255,255,255,0.14);
      color:rgba(255,255,255,0.88);
      display:inline-flex;
      align-items:center;
      justify-content:center;
      transition:background 150ms ease,color 150ms ease;
    }
    .pm-landscape-fab:hover .pm-landscape-pill,.pm-landscape-fab[aria-expanded="true"] .pm-landscape-pill{
      background:rgba(28,30,38,0.88);
      color:#fff;
    }
    .pm-play-menu-pop{
      top:calc(env(safe-area-inset-top) + 36px);
      left:max(calc(env(safe-area-inset-left) + 228px),31%);
      right:auto;
      padding:5px;
      max-height:calc(100dvh - 48px);
      overflow-y:auto;
      overscroll-behavior:contain;
      transform-origin:top left;
    }
    .pm-play-menu-pop .pm-pop-head{padding:4px 9px 6px;margin-bottom:2px}
    .pm-play-menu-pop .pm-pop-name{font-size:12px;line-height:1.3}
    .pm-play-menu-pop .pm-pop-sub{font-size:10.5px;margin-top:1px;line-height:1.25}
    .pm-play-menu-pop .pm-pop-item{min-height:36px;padding:0 9px;font-size:12px;line-height:1.25}
    .pm-play-menu-pop .pm-like-btn{min-height:36px;padding:0 9px;font-size:12px}
    .pm-play-menu-pop .pm-pop-sep{margin:3px 6px}
    @media (max-height:315px){
      .pm-play-menu-pop{top:calc(env(safe-area-inset-top) + 32px);max-height:calc(100dvh - 40px)}
      .pm-play-menu-pop .pm-pop-head{padding:3px 9px 4px}
      .pm-play-menu-pop .pm-pop-item,.pm-play-menu-pop .pm-like-btn{min-height:32px}
    }
    .pm-cinema-meta-left{flex-basis:280px}
  }
}
`;

// Release and project pages use the cinema header instead of the shared navigation.
export const cinemaCssPath = "/assets/portal-play-v1.css";
export const cinemaCss = (SHARED_STYLES + TOAST_STYLES + PLAY_SHELL_STYLES)
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/([,;{}])\s*\n\s*/g, "$1")
  .replace(/;}/g, "}");
