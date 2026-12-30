export const GALLERY_STYLES: string = `
:root{--c-line-strong:rgba(255,255,255,0.12)}
.pm-tabular{font-variant-numeric:tabular-nums}
.pm-popover.pm-popover-left{
  right:auto;
  left:0;
  min-width:152px;
  transform-origin:top left;
}
.pm-pop-item.is-active{background:rgba(10,132,255,0.18);color:#64B5FF}
.pm-pop-check{font-size:11px;opacity:0.95}
.pm-load-more{display:flex;justify-content:center;padding-top:6px}
.pm-gallery-footer{
  margin-top:auto;
  padding:20px 0 6px;
  border-top:1px solid var(--c-line);
  text-align:center;
  font-size:12px;
  color:var(--vg-muted);
}
.pm-gallery-footer-link{
  color:var(--c-text-2);
  transition:color 150ms ease;
}
.pm-gallery-footer-link:hover{
  color:var(--c-text);
  text-decoration:underline;
  text-underline-offset:3px;
}
/* Gallery Stage: Generous Breathing Room, ZERO Nested Borders */
.pm-gallery-stage{
  padding:22px 0 18px;
  display:flex;
  flex-direction:column;
  gap:26px;
}

/* Quiet Typographic Filter Strip (Single Hairline Bottom Border Only) */
.pm-filter-strip{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:space-between;
  gap:14px 20px;
  min-height:44px;
  border-bottom:1px solid var(--c-line);
}
.pm-filter-left{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:16px;
}
.pm-sort-nav{
  display:inline-flex;
  align-items:center;
  gap:22px;
}
.pm-sort-tab{
  position:relative;
  height:44px;
  display:inline-flex;
  align-items:center;
  color:var(--c-text-2);
  font-size:14px;
  font-weight:500;
  letter-spacing:-0.01em;
  white-space:nowrap;
  transition:color 160ms ease;
}
.pm-sort-tab:hover{color:rgba(255,255,255,0.84)}
.pm-sort-tab.is-active{
  color:#fff;
  font-weight:600;
}
.pm-sort-tab.is-active::after{
  content:"";
  position:absolute;
  left:0;
  right:0;
  bottom:-1px;
  height:2px;
  border-radius:2px;
  background:#fff;
}
.pm-ghost-controls{
  display:inline-flex;
  flex-wrap:wrap;
  align-items:center;
  gap:4px;
}
.pm-ghost-btn{
  appearance:none;
  border:none;
  background:transparent;
  color:var(--c-text-2);
  font-size:12.5px;
  font-weight:500;
  padding:5px 9px;
  border-radius:7px;
  cursor:pointer;
  display:inline-flex;
  align-items:center;
  gap:5px;
  white-space:nowrap;
  transition:background 150ms ease,color 150ms ease;
}
.pm-ghost-btn:hover,.pm-ghost-btn[aria-expanded="true"]{
  background:rgba(255,255,255,0.06);
  color:var(--c-text);
}
.pm-ghost-btn.is-filtered{
  background:rgba(255,255,255,0.08);
  color:#fff;
}
.pm-ghost-chip{
  display:inline-flex;
  align-items:center;
  gap:5px;
  padding:5px 10px;
  border-radius:7px;
  background:rgba(255,255,255,0.08);
  color:#fff;
  font-size:12.5px;
  font-weight:500;
  white-space:nowrap;
  transition:background 150ms ease;
}
.pm-ghost-chip:hover{background:rgba(255,255,255,0.14)}
.pm-history{border-radius:999px;box-shadow:inset 0 0 0 1px var(--c-line-strong);padding-inline:12px}
.pm-history[aria-current="true"]{color:var(--c-text);background:rgba(255,255,255,0.1)}
.pm-mine-controls{display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap}
.pm-chev{opacity:0.6;transition:transform 150ms ease}
.pm-ghost-btn[aria-expanded="true"] .pm-chev{transform:rotate(180deg);opacity:0.9}

/* Borderless Spotlight Search Field */
.pm-search-box{
  display:flex;
  align-items:center;
  gap:7px;
  width:236px;
  height:32px;
  padding:0 10px 0 11px;
  border-radius:9px;
  background:rgba(255,255,255,0.048);
  transition:background 160ms ease,box-shadow 160ms ease;
}
.pm-search-box:focus-within{
  background:rgba(255,255,255,0.075);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.18);
}
.pm-search-icon{color:rgba(255,255,255,0.42);flex-shrink:0}
.pm-search-input{
  width:100%;
  min-width:0;
  border:none;
  outline:none;
  background:transparent;
  color:#fff;
  font-size:12.5px;
}
.pm-search-input::placeholder{color:var(--c-text-3)}
.pm-search-input::-webkit-search-cancel-button{-webkit-appearance:none}
.pm-kbd{
  font-size:10px;
  font-weight:500;
  color:var(--c-text-3);
  padding:1.5px 5px;
  border-radius:4px;
  background:rgba(255,255,255,0.06);
  flex-shrink:0;
  pointer-events:none;
}
.pm-search-clear{
  width:18px;
  height:18px;
  border-radius:50%;
  display:inline-grid;
  place-items:center;
  font-size:13px;
  line-height:1;
  color:var(--c-text-2);
  background:rgba(255,255,255,0.08);
  flex-shrink:0;
  transition:background 140ms ease,color 140ms ease;
}
.pm-search-clear:hover{background:rgba(255,255,255,0.16);color:#fff}

/* 4-Column Full-Bleed Borderless 16:9 Art Poster Wall */
.pm-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));column-gap:24px;row-gap:32px}
@media (max-width:1160px){.pm-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:820px){
  .pm-grid{grid-template-columns:repeat(2,minmax(0,1fr));column-gap:18px;row-gap:26px}
  .pm-search-box{width:200px}
}
@media (max-width:540px){
  .pm-grid{grid-template-columns:1fr;row-gap:26px}
  .pm-filter-strip{padding-bottom:10px;gap:10px}
  .pm-search-box{width:100%;margin-bottom:0}
}

.pm-game-item{
  display:flex;
  flex-direction:column;
  min-width:0;
}
.pm-art-frame{
  position:relative;
  display:block;
  aspect-ratio:16/9;
  border-radius:12px;
  overflow:hidden;
  background:#14161C;
  box-shadow:0 10px 28px rgba(0,0,0,0.45),inset 0 0 0 1px rgba(255,255,255,0.09);
  transition:transform 220ms var(--c-ease),box-shadow 220ms var(--c-ease);
  will-change:transform;
}
.pm-art-frame::after{
  content:"";
  position:absolute;
  inset:0;
  border-radius:inherit;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.09);
  pointer-events:none;
  z-index:3;
  transition:box-shadow 220ms var(--c-ease);
}
.pm-game-item:hover .pm-art-frame,.pm-art-frame:focus-visible{
  transform:translateY(-2px) scale(1.018);
  box-shadow:0 18px 38px rgba(0,0,0,0.62),inset 0 0 0 1px rgba(255,255,255,0.18);
  outline:none;
}
.pm-game-item:hover .pm-art-frame::after,.pm-art-frame:focus-visible::after{
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.18);
}
.pm-art-frame img{
  width:100%;
  height:100%;
  object-fit:cover;
  display:block;
}
.pm-art-fallback{
  width:100%;
  height:100%;
  background:linear-gradient(145deg,#1A1D26,#111319);
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:center;
  gap:6px;
  padding:16px;
  text-align:center;
}
.pm-art-fallback-title{
  font-size:13px;
  font-weight:560;
  color:rgba(255,255,255,0.72);
  max-width:84%;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-art-fallback-dim{
  font-size:11px;
  color:var(--c-text-3);
  letter-spacing:0.04em;
}

/* Hover Scrim + 1-2 Line Description + Frosted White Play Pill */
.pm-art-hover{
  position:absolute;
  inset:0;
  z-index:2;
  background:linear-gradient(180deg,rgba(11,12,15,0) 16%,rgba(11,12,15,0.48) 56%,rgba(11,12,15,0.88) 100%);
  opacity:0;
  transition:opacity 200ms ease;
  padding:12px;
  display:flex;
  flex-direction:column;
  justify-content:flex-end;
  gap:8px;
  pointer-events:none;
}
.pm-game-item:hover .pm-art-hover,.pm-game-item:focus-within .pm-art-hover{opacity:1}
.pm-hover-desc{
  font-size:11.5px;
  line-height:1.42;
  color:rgba(255,255,255,0.92);
  text-shadow:0 1px 4px rgba(0,0,0,0.6);
  display:-webkit-box;
  -webkit-line-clamp:2;
  -webkit-box-orient:vertical;
  overflow:hidden;
}
.pm-hover-foot{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
}
.pm-play-glass{
  display:inline-flex;
  align-items:center;
  gap:5px;
  padding:4.5px 11px;
  border-radius:999px;
  background:rgba(255,255,255,0.92);
  color:#0B0C0F;
  font-size:11px;
  font-weight:600;
  letter-spacing:-0.01em;
  box-shadow:0 4px 14px rgba(0,0,0,0.35);
}
.pm-hover-engine{
  font-size:10.5px;
  font-weight:500;
  color:rgba(255,255,255,0.7);
}

/* Quiet 2-Row Canvas Typography */
.pm-meta-block{padding:10px 2px 0}
.pm-meta-row-1{
  display:flex;
  align-items:baseline;
  justify-content:space-between;
  gap:8px;
}
.pm-g-title{
  margin:0;
  font-size:14px;
  font-weight:550;
  letter-spacing:-0.015em;
  color:var(--c-text);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  min-width:0;
}
.pm-g-title a:hover{color:#fff}
.pm-card-sub{
  margin-top:4px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  font-size:11px;
  color:var(--c-text-3);
  min-width:0;
}
.pm-card-remix-src{
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  min-width:0;
}
.pm-card-remixable{
  display:inline-flex;
  align-items:center;
  gap:4px;
  color:rgba(255,255,255,0.52);
  flex-shrink:0;
}
.pm-g-dim{
  font-size:10.5px;
  font-weight:500;
  color:var(--c-text-3);
  flex-shrink:0;
}
.pm-g-dim.pm-versions{color:var(--c-text-2)}
.pm-meta-row-2{
  margin-top:4px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  font-size:12px;
  color:rgba(255,255,255,0.52);
}
.pm-author-cell{
  display:inline-flex;
  align-items:center;
  gap:6px;
  min-width:0;
}
.pm-author-name{
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-stats-cell{
  display:inline-flex;
  align-items:center;
  gap:10px;
  font-variant-numeric:tabular-nums;
  color:var(--c-text-3);
  flex-shrink:0;
}
.pm-trash{
  display:inline-grid;
  place-items:center;
  width:28px;
  height:28px;
  margin:-4px -5px -4px -4px;
  padding:0;
  border:0;
  border-radius:8px;
  background:transparent;
  color:var(--c-text-2);
  cursor:pointer;
  transition:background 150ms ease,color 150ms ease;
}
.pm-trash:hover,.pm-trash:focus-visible{
  background:rgba(255,69,58,0.1);
  color:#ff9089;
}
@media (pointer:coarse){
  .pm-trash{width:44px;height:44px;margin:-8px -6px -8px 0}
  .pm-mine-controls a{min-height:44px}
}
.pm-view-stat{
  display:inline-flex;
  align-items:center;
  gap:3.5px;
  font-variant-numeric:tabular-nums;
}
`;
