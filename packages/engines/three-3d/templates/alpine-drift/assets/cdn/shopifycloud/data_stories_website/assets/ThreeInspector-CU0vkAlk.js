import{jn as e,qa as t}from"./worldTime-Czd1qRVo.js";import{d as n,s as r}from"./react-XMpEB8Iu.js";import"./three.core-BpIcZScr.js";import{t as i}from"./RendererInspector-BOtoDqM1.js";import{$ as a}from"./three.tsl-X92AfIIF.js";var o=n(r()),s=30,c=900;function l(e,t,n,r){return{kind:e,key:t,label:``,sub:``,title:``,parent:n,children:new Map,ref:r,off:!1,seq:0,frame:-1,drew:!1,accDraws:0,accTris:0,draws:0,tris:0,instances:1,gpuAcc:0,gpuN:0,gpu:NaN}}function u(e,t){e.frame!==t&&(e.drew&&(e.draws=e.accDraws,e.tris=e.accTris),e.frame=t,e.drew=!1,e.accDraws=0,e.accTris=0)}var d={dualfilterbloom:`Bloom`,bloom:`Bloom`,smaanode:`SMAA`,smaa:`SMAA`};function f(e){if(e.startsWith(`Shadow Map`))return{group:`Shadows`,short:e.replace(/ → .*$/,``)};if(e.startsWith(`Render Pipeline`))return{group:`Output`,short:`final`};let[t,n=``]=e.split(` → `),r=t.replace(/^QuadMesh /,``).split(` `),i=r[r.length-1]??``,a=n.includes(`.`)?n:i,o=a.search(/[._]/),s=o>0?a.slice(0,o):a;return{group:d[s.toLowerCase()]??(t.startsWith(`Scene`)?`Scene`:s||t),short:((o>0?a.slice(o+1):``)||t).replace(/^(\D+)(\d)/,`$1 $2`)}}function p(e){if(e.deepLabel!==void 0)return e.deepLabel;let t=e.name||`pass`,n=e.scene;n?.isQuadMesh===!0&&n.material?.name&&(t+=` ${n.material.name}`);let r=e.renderTarget;return r==null?t+=` → canvas`:r.texture?.name?t+=` → ${r.texture.name}`:t+=` → ${r.width??0}×${r.height??0}`,e.deepLabel=t,t}function m(e){let t=[],n=null;for(let r=e;r!==null&&r.isScene!==!0;r=r.parent)r.name&&(t.unshift(r.name),n===null&&r!==e&&(n=r.name));let r=e.name;return r||=n?`${n} › ${e.type}`:e.type,{label:r,title:`${t.join(` › `)||`(unnamed)`}\n${e.type} ${e.uuid}`}}var h=class{passes=new Map;offObjects=new Set;offMaterials=new Set;solo=null;hoverSolo=null;claimedDraws=0;claimedTris=0;renderer;getCurrentPass;installed=!1;original=null;seqFrame=-1;seqNext=0;constructor(e,t){this.renderer=e,this.getCurrentPass=t}get enabled(){return this.installed}get frame(){return this.renderer.info.frame}install(){if(this.installed)return;this.installed=!0;let e=this.renderer,t=e.renderObject;this.original=t;let n=e.info.render,r=this;e.renderObject=function(i,a,o,s,c,l,u,d,f){if(e._handleObjectFunction!==e._renderObjectDirect){t.call(e,i,a,o,s,c,l,u,d,f);return}let p=e.info.frame,m=r.passNode(p),h=r.childNode(m,c,`mat`,p),g=r.childNode(h,i,`obj`,p);if(g.instances=i.isInstancedMesh===!0||i.isBatchedMesh===!0?i.count??1:s.instanceCount??1,r.isSkipped(m,h,g,i,c))return;let _=n.drawCalls,v=n.triangles,y=r.claimedDraws,b=r.claimedTris;t.call(e,i,a,o,s,c,l,u,d,f);let x=n.drawCalls-_-(r.claimedDraws-y),S=n.triangles-v-(r.claimedTris-b);r.claimedDraws+=x,r.claimedTris+=S,m.drew=h.drew=g.drew=!0,m.accDraws+=x,h.accDraws+=x,g.accDraws+=x,m.accTris+=S,h.accTris+=S,g.accTris+=S}}uninstall(){this.installed&&(this.installed=!1,this.original&&(this.renderer.renderObject=this.original),this.original=null)}reset(){let e=t=>{t.off=!1;for(let n of t.children.values())e(n)};for(let t of this.passes.values())e(t);this.offObjects.clear(),this.offMaterials.clear(),this.solo=null,this.hoverSolo=null}isOff(e){return e.off?!0:e.ref===null?!1:e.kind===`obj`?this.offObjects.has(e.ref):this.offMaterials.has(e.ref)}offCount(){let e=this.offObjects.size+this.offMaterials.size,t=n=>{n.off&&(e+=1);for(let e of n.children.values())t(e)};for(let e of this.passes.values())t(e);return e}isVisible(e,t){return e.frame>=t-s||e.off||e===this.solo}shown(e){return e.drew?{draws:e.accDraws,tris:e.accTris,live:!0}:{draws:e.draws,tris:e.tris,live:!1}}addGpuFrame(e){let t=new Map;for(let n of e){if(n.gpuNotAvailable===!0)continue;let e=this.passes.get(p(n));e!==void 0&&t.set(e,(t.get(e)??0)+(n.gpu??0))}for(let[e,n]of t)e.gpuAcc+=n,e.gpuN+=1}drainGpu(){for(let e of this.passes.values())e.gpuN>0&&(e.gpu=e.gpuAcc/e.gpuN),e.gpuAcc=0,e.gpuN=0}prune(e){let t=t=>t.frame<e-c&&!t.off&&t!==this.solo,n=e=>{for(let[r,i]of e.children)n(i),t(i)&&i.children.size===0&&e.children.delete(r)};for(let[e,r]of this.passes)n(r),t(r)&&r.children.size===0&&this.passes.delete(e)}isSkipped(e,t,n,r,i){if(e.off||t.off||n.off||this.offObjects.has(r)||this.offMaterials.has(i))return!0;let a=this.hoverSolo??this.solo;return a!==null&&a!==t&&a!==n&&(a.kind===`obj`?a.parent?.parent:a.parent)===e}passNode(e){let t=this.getCurrentPass(),n=t===null?`(outside a pass)`:p(t),r=this.passes.get(n);return r===void 0&&(r=l(`pass`,n,null,null),r.label=n,r.title=n,this.passes.set(n,r)),r.frame!==e&&(this.seqFrame!==e&&(this.seqFrame=e,this.seqNext=0),r.seq=this.seqNext++,u(r,e)),r}childNode(e,t,n,r){let i=e.children.get(t);if(i===void 0){if(i=l(n,`${e.key}/${t.uuid}`,e,t),n===`mat`){let e=t;i.label=e.name||e.type,i.sub=e.name?e.type:``,i.title=`${e.name||`(unnamed)`}\n${e.type} ${e.uuid}`}else{let{label:e,title:n}=m(t);i.label=e,i.title=n}e.children.set(t,i)}return u(i,r),i}},g=`#5aa2ff`,_=`#ffab52`;function v(e){let t=e.gpu;for(let n of e.children)t+=v(n);return t}var y=class extends i{samples=[];deep=null;resolveFrame(e){if(e.compactSampled===!0)return;e.compactSampled=!0,this.deep?.enabled===!0&&this.deep.addGpuFrame(e.renders);let t=0;for(let n of e.children)t+=n.cpu;let n=0,r=!0;for(let t of e.renders)n+=t.gpu,t.gpuNotAvailable===!0&&(r=!1);for(let t of e.computes)n+=t.gpu,t.gpuNotAvailable===!0&&(r=!1);let i=0,a=0,o=e=>{for(let t of e)t.scene?.isScene===!0?(i+=t.cpu,a+=v(t)):o(t.children)};o(e.children),this.samples.push({totalCpu:t,sceneCpu:i,totalGpu:n,sceneGpu:a,gpuValid:r}),this.samples.length>240&&this.samples.shift()}},b=`
.compact-stats {
  position: fixed;
  top: 12px;
  left: 12px;
  z-index: 1001;
  min-width: 252px;
  padding: 8px 10px 9px;
  background: rgba(14, 14, 22, 0.92);
  border: 1px solid #262636;
  border-radius: 8px;
  color: #c9c9dc;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  line-height: 1.6;
  font-variant-numeric: tabular-nums;
  user-select: none;
  touch-action: none;
  cursor: grab;
}
.compact-stats.cs-dragging {
  cursor: grabbing;
}
.compact-stats .cs-big {
  font-size: 15px;
  font-weight: 700;
  color: #ffffff;
}
.compact-stats .cs-fps-cell {
  grid-column: 1 / 3;
  white-space: nowrap;
}
.compact-stats .cs-dim {
  color: #9a9ab0;
}
.compact-stats .cs-timing {
  display: grid;
  grid-template-columns: 26px 58px 1fr 62px;
  gap: 1px 8px;
  align-items: center;
}
.compact-stats .cs-label {
  color: #9a9ab0;
  white-space: nowrap;
}
.compact-stats .cs-ms {
  text-align: right;
  color: #ffffff;
}
.compact-stats .cs-bar {
  display: flex;
  height: 5px;
  border-radius: 2.5px;
  background: #262636;
  overflow: hidden;
}
.compact-stats .cs-bar i {
  display: block;
  height: 100%;
}
.compact-stats .cs-bar .cs-s {
  background: ${g};
}
.compact-stats .cs-bar .cs-p {
  background: ${_};
}
.compact-stats .cs-pct {
  text-align: right;
  white-space: nowrap;
}
.compact-stats span.cs-s {
  color: ${g};
}
.compact-stats span.cs-p {
  color: ${_};
}
.compact-stats .cs-bar-legend {
  text-align: center;
  font-size: 9px;
  line-height: 1.4;
  color: #9a9ab0;
  /* The fps number makes this row taller; hug the bars the legend labels. */
  align-self: end;
}
.compact-stats hr {
  border: none;
  border-top: 1px solid #262636;
  margin: 6px -10px;
}
.compact-stats .cs-num {
  color: #ffffff;
}
.compact-stats .cs-res {
  display: grid;
  grid-template-columns: 1fr auto auto;
  gap: 0 10px;
}
.compact-stats .cs-count {
  text-align: right;
  color: #ffffff;
}
.compact-stats .cs-bytes {
  min-width: 58px;
  text-align: right;
  color: #ffffff;
}
.compact-stats .cs-sub {
  color: #9a9ab0;
}
.compact-stats .cs-sub.cs-label {
  padding-left: 12px;
}
.compact-stats .cs-sizes {
  grid-column: 1 / -1;
  padding-left: 18px;
  font-size: 9px;
  line-height: 1.5;
  color: #70708a;
  white-space: pre-line;
}
.compact-stats .cs-toggle {
  cursor: pointer;
}
.compact-stats .cs-toggle:hover {
  color: #ffffff;
}
.compact-stats .cs-res.cs-collapsed .cs-sub,
.compact-stats .cs-res.cs-collapsed .cs-sizes {
  display: none;
}
.compact-stats.cs-deep-open {
  width: 400px;
}
.compact-stats .cs-deep-head {
  display: flex;
  gap: 8px;
  align-items: baseline;
}
.compact-stats .cs-deep-head .cs-grow {
  flex: 1;
}
.compact-stats .cs-deep-body {
  max-height: 55vh;
  overflow-y: auto;
  overflow-x: hidden;
  margin: 4px -6px 0 0;
  padding-right: 6px;
  cursor: default;
  overscroll-behavior: contain;
}
.compact-stats .cs-drow {
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr) 30px 44px 40px 14px;
  gap: 0 6px;
  align-items: center;
  line-height: 1.55;
}
.compact-stats .cs-drow:not(.cs-dhead) {
  cursor: pointer;
}
.compact-stats .cs-drow:hover {
  background: rgba(255, 255, 255, 0.05);
}
.compact-stats .cs-dcaret {
  display: inline-block;
  width: 12px;
  color: #9a9ab0;
}
.compact-stats .cs-dcaret:hover {
  color: #ffffff;
}
.compact-stats .cs-dhead {
  color: #70708a;
  font-size: 9px;
}
.compact-stats .cs-dchk {
  width: 10px;
  height: 10px;
  margin: 0;
  accent-color: ${g};
  cursor: pointer;
}
.compact-stats .cs-dname {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  cursor: pointer;
}
.compact-stats .cs-drow.cs-kgroup .cs-dname,
.compact-stats .cs-drow.cs-kpass .cs-dname {
  color: #ffffff;
}
.compact-stats .cs-dname i {
  font-style: normal;
  color: #70708a;
}
.compact-stats .cs-dnum {
  text-align: right;
  color: #ffffff;
  white-space: nowrap;
}
.compact-stats .cs-dsolo {
  /* fill the whole row height (rows touch, no gap) so sweeping the mouse
     down the eye column goes eye -> eye with no dead strip between them */
  align-self: stretch;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #50506a;
  cursor: pointer;
}
.compact-stats .cs-dsolo svg {
  width: 12px;
  height: 12px;
}
.compact-stats .cs-drow:hover .cs-dsolo {
  color: #9a9ab0;
}
.compact-stats .cs-dsolo:hover,
.compact-stats .cs-drow.cs-solo .cs-dsolo {
  color: ${_} !important;
}
.compact-stats .cs-drow.cs-solo .cs-dname,
.compact-stats .cs-drow.cs-hsolo .cs-dname {
  color: ${_};
}
/* stale = not drawn this frame (off, solo'd out, or culled): last measured */
.compact-stats .cs-drow.cs-stale .cs-dnum {
  color: #70708a;
}
.compact-stats .cs-drow.cs-off .cs-dname,
.compact-stats .cs-drow.cs-inh .cs-dname {
  color: #60607a;
  text-decoration: line-through;
}
.compact-stats .cs-drow.cs-inh .cs-dchk {
  opacity: 0.4;
}
`;function x(e){return e>=1073741824?`${(e/1024**3).toFixed(2)} GB`:e>=1048576?`${(e/1024**2).toFixed(1)} MB`:`${(e/1024).toFixed(1)} KB`}function S(e){return e>=1e6?`${(e/1e6).toFixed(1)}M`:e>=1e4?`${(e/1e3).toFixed(1)}k`:String(e)}function C(e){let{format:t,type:n}=e;if(e.isDepthTexture===!0)return t===1027?`depth24+s8`:t===1026&&n===1015?`depth32f`:t===1026?`depth24`:`depth?${String(t)}`;let r;t===1023?r=`rgba`:t===1030?r=`rg`:t===1028&&(r=`r`);let i;return n===1009?i=`8`:n===1016?i=`16f`:n===1015?i=`32f`:n===1014&&(i=`32u`),r===void 0||i===void 0?`?${String(t)}/${String(n)}`:r+i}function w(e){let t=e=>+!!e.label.startsWith(`depth`),n=[...e].sort((e,n)=>n.w*n.h-e.w*e.h||n.w-e.w||n.h-e.h||t(e)-t(n)||e.label.localeCompare(n.label)),r=[],i=0;for(;i<n.length;){let e=1;for(;i+e<n.length&&n[i+e].w===n[i].w&&n[i+e].h===n[i].h&&n[i+e].label===n[i].label;)e+=1;r.push(`${n[i].w}×${n[i].h} (${n[i].label})${e>1?` ·${e}`:``}`),i+=e}return r.join(`
`)}var T={output:`scene`,depth:`scene`,idMask:`outlines`},E={DualFilterBloom:`bloom`,PMREM:`env`};function D(e){if(e.renderTarget?.isPostProcessingRenderTarget===!0)return`output fb`;let t=e.name??``,n=T[t];if(n!==void 0)return n;let r=t.indexOf(`.`);if(r<=0)return`other`;let i=t.slice(0,r);return E[i]??i}function O(e,t,n=``){let r=document.createElement(`span`);return r.className=e,r.textContent=n,t.appendChild(r),r}function k(e,t){let n=document.createElement(`div`);return n.className=e,t.appendChild(n),n}var A=`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5z"/><circle cx="8" cy="8" r="2.2" fill="currentColor" stroke="none"/></svg>`;function j(e,t,n){let r=`compact-stats-deep-open`,i=n;if(!i)try{i=window.localStorage.getItem(r)===`1`}catch{}e.appendChild(document.createElement(`hr`));let a=k(`cs-deep-head`,e),o=O(`cs-label cs-toggle`,a,``),s=O(`cs-dim cs-grow`,a,``),c=O(`cs-label cs-toggle`,a,`reset`);c.title=`turn every draw back on and clear solo`;let l=k(`cs-deep-body`,e),u=k(`cs-drow cs-dhead`,l);O(``,u),O(``,u,`effect › pass › material › object`),O(`cs-dnum`,u,`draws`).style.color=`inherit`,O(`cs-dnum`,u,`tris`).style.color=`inherit`;let d=O(`cs-dnum`,u,`gpu ms`);d.style.color=`inherit`,d.title=`per-pass GPU timestamp, averaged over the last 250 ms (per-draw GPU time does not exist in WebGPU: toggle rows and watch this / fps)`,O(``,u);let p=new Set,m=new Map,h=``,g=new Map,_=new Map,v=e=>{let t=g.get(e);return t===void 0&&(t={kind:`group`,key:`group:${e}`,label:e,sub:``,title:e,parent:null,children:new Map,ref:null,off:!1,seq:0,frame:-1,drew:!1,accDraws:0,accTris:0,draws:0,tris:0,instances:1,gpuAcc:0,gpuN:0,gpu:NaN},g.set(e,t)),t},y=new Map,b=e=>_.get(e)??[],x=e=>e.kind===`group`?b(e).every(e=>t.isOff(e)):t.isOff(e),C=e=>{if(e.kind!==`group`)return t.shown(e);let n=0,r=0,i=!1;for(let a of b(e)){let e=t.shown(a);n+=e.draws,r+=e.tris,i||=e.live}return{draws:n,tris:r,live:i}},w=()=>{o.textContent=`${i?`▾`:`▸`} deep draws`,l.style.display=i?``:`none`,c.style.display=i?``:`none`,e.classList.toggle(`cs-deep-open`,i),i?t.install():t.uninstall(),s.textContent=i?``:`off (no overhead)`};o.addEventListener(`click`,()=>{i=!i;try{window.localStorage.setItem(r,i?`1`:`0`)}catch{}w()}),c.addEventListener(`click`,()=>{t.reset()});let T=e=>{let t=document.createElement(`div`);t.className=`cs-drow cs-k${e.kind}`,t.dataset.key=e.key;let n=document.createElement(`input`);n.type=`checkbox`,n.className=`cs-dchk`,n.title=e.kind===`group`?`toggle the whole effect (or click the row)`:e.kind===`pass`?`toggle every draw in this pass (or click the row)`:`toggle (or click the row; shift: in every pass)`,t.appendChild(n);let r=O(`cs-dname`,t);r.title=e.title;let i=O(`cs-dnum`,t),a=O(`cs-dnum`,t),o=O(`cs-dnum`,t),s=O(`cs-dsolo`,t);return(e.kind===`mat`||e.kind===`obj`)&&(s.innerHTML=A,s.title=`hover: solo within this pass · click: pin solo`),{el:t,chk:n,name:r,draws:i,tris:a,gpu:o,node:e}},E=e=>{let t=(e?.closest?.(`.cs-dsolo`))?.closest(`.cs-drow`),n=t?.dataset.key?m.get(t.dataset.key):void 0;return n!==void 0&&(n.node.kind===`mat`||n.node.kind===`obj`)?n:void 0};l.addEventListener(`pointerover`,e=>{let n=E(e.target);n!==void 0&&t.hoverSolo!==n.node&&(t.hoverSolo=n.node,M(!1))}),l.addEventListener(`pointerout`,e=>{E(e.target)!==void 0&&e.relatedTarget?.closest?.(`.cs-dsolo`)==null&&(t.hoverSolo=null,M(!1))}),l.addEventListener(`click`,e=>{let n=e.target,r=n.closest(`.cs-drow`),i=r?.dataset.key?m.get(r.dataset.key):void 0;if(i===void 0)return;let{node:a}=i;if(n.closest(`.cs-dsolo`)!==null)(a.kind===`mat`||a.kind===`obj`)&&(t.solo=t.solo===a?null:a);else if(n.closest(`.cs-dcaret`)!==null)p.has(a.key)?p.delete(a.key):p.add(a.key);else if(a.kind===`obj`&&(e.altKey||e.metaKey)){let e=a.parent?.ref;window.$deep={object:a.ref,material:e},console.log(`[deep draws] ${a.label} (window.$deep)`,a.ref,e)}else if(a.kind===`group`){let e=x(a);for(let t of b(a))t.off=!e}else t.isOff(a)?(a.off=!1,a.ref!==null&&(t.offObjects.delete(a.ref),t.offMaterials.delete(a.ref))):e.shiftKey&&a.ref!==null?(a.kind===`obj`?t.offObjects:t.offMaterials).add(a.ref):a.off=!0;M(!1)});let D=(e,t)=>{if(t)return``;if(e.kind===`pass`)return Number.isFinite(e.gpu)?e.gpu.toFixed(2):``;if(e.kind!==`group`)return``;let n=b(e).map(e=>e.gpu).filter(Number.isFinite);return n.length?n.reduce((e,t)=>e+t,0).toFixed(2):``},j=!1,M=(e=!0,n=j)=>{if(j=n,!i)return;let r=t.frame;e&&(t.drainGpu(),t.prune(r));let a=(e,n)=>{let r=t.shown(e),i=t.shown(n);return i.tris-r.tris||i.draws-r.draws||e.label.localeCompare(n.label)},o=e=>[...e].filter(e=>t.isVisible(e,r)),c=[],d=o(t.passes.values()).sort((e,t)=>(e.frame===r?0:1)-(t.frame===r?0:1)||e.seq-t.seq),g=0,w=0;_.clear(),y.clear();let E=[];for(let e of d){e.frame===r&&(g+=e.accDraws,w+=e.accTris);let{group:t,short:n}=f(e.label),i=v(t);_.has(i)||(_.set(i,[]),E.push(i)),_.get(i).push(e),y.set(e,n)}let k=(e,n,r)=>{if(c.push({node:e,depth:n,inherited:r}),!p.has(e.key))return;let i=r||t.isOff(e);for(let r of o(e.children.values()).sort(a)){if(c.push({node:r,depth:n+1,inherited:i}),!p.has(r.key))continue;let e=i||t.isOff(r);for(let t of o(r.children.values()).sort(a))c.push({node:t,depth:n+2,inherited:e})}};for(let e of E){let t=b(e);if(t.length===1)y.set(t[0],e.label),k(t[0],0,!1);else if(c.push({node:e,depth:0,inherited:!1}),p.has(e.key))for(let e of t)k(e,1,!1)}let A=c.map(e=>e.node.key).join(`
`);if(A!==h){h=A;let e=new Set,t=[u];for(let{node:n}of c){e.add(n.key);let r=m.get(n.key);(r===void 0||r.node!==n)&&(r=T(n),m.set(n.key,r)),t.push(r.el)}for(let t of[...m.keys()])e.has(t)||m.delete(t);l.replaceChildren(...t)}for(let{node:e,depth:r,inherited:i}of c){let a=m.get(e.key);if(a===void 0)continue;let s=x(e),c=C(e);a.chk.checked=!s,a.el.classList.toggle(`cs-off`,s),a.el.classList.toggle(`cs-inh`,i&&!s),a.el.classList.toggle(`cs-solo`,t.solo===e),a.el.classList.toggle(`cs-hsolo`,t.hoverSolo===e),a.el.classList.toggle(`cs-stale`,!c.live);let l=e.kind===`obj`?``:p.has(e.key)?`▾`:`▸`,u=e.sub;if(e.kind===`obj`&&e.instances>1)u=`×${S(e.instances)}`;else if(e.kind===`group`)u=`${b(e).length} passes`;else if(e.kind!==`obj`){let t=o(e.children.values()).length;u=u?`${u} · ${t}`:String(t)}let d=y.get(e)??e.label,f=`${r}|${l}|${d}|${u}`;if(a.name.dataset.sig!==f&&(a.name.dataset.sig=f,a.name.textContent=``,a.name.append(`\xA0\xA0`.repeat(r)),l&&O(`cs-dcaret`,a.name,l),a.name.append(d),u)){let e=document.createElement(`i`);e.textContent=` ${u}`,a.name.append(e)}a.draws.textContent=String(c.draws),a.tris.textContent=S(Math.round(c.tris)),a.gpu.textContent=D(e,n)}let M=t.offCount();s.textContent=`${g} draws · ${S(Math.round(w))} tris`+(M>0?` · ${M} off`:``)+(t.hoverSolo===null?t.solo===null?``:` · solo`:` · solo (hover)`)};return w(),{update:e=>M(!0,e)}}function M(t,n){let r=document.createElement(`div`);r.className=`compact-stats`;let i=`compact-stats-pos`,a=(e,t)=>{r.style.left=`${e}px`,r.style.top=`${t}px`};try{let e=window.localStorage.getItem(i);if(e!==null){let[t,n]=e.split(`,`).map(Number);Number.isFinite(t)&&Number.isFinite(n)&&a(Math.min(Math.max(t,0),Math.max(window.innerWidth-252,0)),Math.min(Math.max(n,0),Math.max(window.innerHeight-60,0)))}}catch{}let o=null,s=0,c=0;r.addEventListener(`pointerdown`,e=>{if(e.button!==0)return;let t=e.target;if(t!==null&&t.closest(`.cs-toggle, .cs-deep-body`)!==null)return;let n=r.getBoundingClientRect();s=e.clientX-n.left,c=e.clientY-n.top,o=e.pointerId,r.setPointerCapture(e.pointerId),r.classList.add(`cs-dragging`)}),r.addEventListener(`pointermove`,e=>{if(o!==e.pointerId)return;let t=r.getBoundingClientRect();a(Math.min(Math.max(e.clientX-s,0),Math.max(window.innerWidth-t.width,0)),Math.min(Math.max(e.clientY-c,0),Math.max(window.innerHeight-t.height,0)))});let l=e=>{if(o!==e.pointerId)return;o=null,r.classList.remove(`cs-dragging`);let t=r.getBoundingClientRect();try{window.localStorage.setItem(i,`${Math.round(t.left)},${Math.round(t.top)}`)}catch{}};r.addEventListener(`pointerup`,l),r.addEventListener(`pointercancel`,l);let u=k(`cs-timing`,r),d=O(`cs-fps-cell`,u),f=O(`cs-big`,d,`0`);O(`cs-dim`,d,` fps`);let p=O(`cs-bar-legend`,u);O(`cs-s`,p,`scene`),p.appendChild(document.createTextNode(` / `)),O(`cs-p`,p,`post`),O(``,u);let m=e=>{O(`cs-label`,u,e);let t=O(`cs-ms`,u,`–`),n=k(`cs-bar`,u),r=document.createElement(`i`);r.className=`cs-s`;let i=document.createElement(`i`);i.className=`cs-p`,n.append(r,i);let a=O(`cs-pct`,u);return{ms:t,sceneBar:r,postBar:i,scenePct:O(`cs-s`,a,`–`),postPct:O(`cs-p`,a,``)}},h=m(`cpu`),g=m(`gpu`),_=m(`sum`);r.appendChild(document.createElement(`hr`));let v=k(`cs-line`,r);O(`cs-dim`,v,`draws `);let y=O(`cs-num`,v,`0`);O(`cs-dim`,v,` · tris `);let b=O(`cs-num`,v,`0`),T=k(`cs-line`,r);O(`cs-dim`,T,`hdr `);let E=O(`cs-num`,T,`–`),A=O(`cs-dim`,T,``),M=k(`cs-res`,r),N=e=>({label:O(`cs-label`,M,e),count:O(`cs-count`,M,``),bytes:O(`cs-bytes`,M,``)}),P=N(`render targets`),I=N(`rt textures`),L=N(`textures`),R=N(`attributes`),z=N(`index attrs`),B=N(`programs`),V=N(`uniform bufs`),H=N(`total`),U=new Map,W=``,G=e=>{let t=e.join(`|`);if(t!==W){W=t;for(let e of U.values())e.label.remove(),e.count.remove(),e.bytes.remove(),e.sizes.remove();U=new Map;for(let t of e){let e=document.createElement(`span`);e.className=`cs-label cs-sub`,e.textContent=t;let n=document.createElement(`span`);n.className=`cs-count cs-sub`;let r=document.createElement(`span`);r.className=`cs-bytes cs-sub`;let i=document.createElement(`span`);i.className=`cs-sizes`,M.insertBefore(e,L.label),M.insertBefore(n,L.label),M.insertBefore(r,L.label),M.insertBefore(i,L.label),U.set(t,{label:e,count:n,bytes:r,sizes:i})}}},K=`compact-stats-rt-expanded`,q=!1;try{q=window.localStorage.getItem(K)===`1`}catch{}let J=()=>{M.classList.toggle(`cs-collapsed`,!q),I.label.textContent=`${q?`▾`:`▸`} rt textures`};I.label.classList.add(`cs-toggle`),I.label.addEventListener(`click`,()=>{q=!q;try{window.localStorage.setItem(K,q?`1`:`0`)}catch{}J()}),J();let Y=j(r,t,n),X=!1,Z=(e,t,n,r,i=``)=>{if(!r){e.ms.textContent=i?`n/a`:`–`,e.sceneBar.style.flexGrow=`0`,e.postBar.style.flexGrow=`0`,e.scenePct.textContent=i||`–`,e.postPct.textContent=``,e.scenePct.title=i?`Per-pass GPU timestamps overlap on this GPU (Apple / tile-based GPUs under Chrome's Metal backend): every pass reports roughly the whole frame, so their sum is meaningless. Use fps / frame ms.`:``;return}let a=t>0?n/t:0,o=Math.round(a*100);e.ms.textContent=`${t.toFixed(2)} ms`,e.sceneBar.style.flexGrow=String(a),e.postBar.style.flexGrow=String(1-a),e.scenePct.textContent=`${o}%`,e.postPct.textContent=` / ${100-o}%`};return{root:r,update:(t,n)=>{let r=t.samples.splice(0,t.samples.length);if(r.length>0){let e=0,n=0,i=0,a=0,o=!0;for(let t of r)e+=t.totalCpu,n+=t.sceneCpu,i+=t.totalGpu,a+=t.sceneGpu,t.gpuValid||(o=!1);let s=r.length;e/=s,n/=s,i/=s,a/=s;let c=Number.isFinite(t.fps)?t.fps:0;f.textContent=c.toFixed(0);let l=c>0?1e3/c:1/0,u=o&&i>l*1.5,d=u?`overlap (hover)`:``;X=u,Z(h,e,n,!0),Z(g,i,a,o&&!u,d),Z(_,e+i,n+a,o&&!u,d)}let{render:i,memory:a}=n.info,o=e(n),s=o.on?`on`:`off`;E.textContent!==s&&(E.textContent=s);let c=o.reason?` (${o.reason})`:``;A.textContent!==c&&(A.textContent=c),y.textContent=String(i.drawCalls),b.textContent=S(i.triangles);let l=F(n.info),u=0,d=0,p=0,m=0,v=new Map;for(let[e,t]of l){let n=e;if(n.isTexture!==!0)continue;let r=typeof t==`number`?t:0;if(n.isRenderTargetTexture===!0||n.isDepthTexture===!0){u+=1,d+=r;let e=D(n),t=v.get(e)??{count:0,bytes:0,sizes:[]};t.count+=1,t.bytes+=r;let i=n.renderTarget?.samples??0;t.sizes.push({w:n.image?.width??0,h:n.image?.height??0,label:i>1?`${C(n)} ×${i}`:C(n)}),v.set(e,t)}else p+=1,m+=r}P.count.textContent=String(a.renderTargets),I.count.textContent=String(u),I.bytes.textContent=x(d);let T=[...v.keys()].sort((e,t)=>e===`other`?1:t===`other`?-1:e.localeCompare(t));G(T);for(let e of T){let t=U.get(e),n=v.get(e);t!==void 0&&n!==void 0&&(t.count.textContent=String(n.count),t.bytes.textContent=x(n.bytes),t.sizes.textContent=w(n.sizes))}L.count.textContent=String(p),L.bytes.textContent=x(m),R.count.textContent=String(a.attributes),R.bytes.textContent=x(a.attributesSize),z.count.textContent=String(a.indexAttributes),z.bytes.textContent=x(a.indexAttributesSize),B.count.textContent=String(a.programs),B.bytes.textContent=x(a.programsSize),V.count.textContent=String(a.uniformBuffers),V.bytes.textContent=x(a.uniformBuffersSize),H.bytes.textContent=x(a.total),Y.update(X)},dispose:()=>t.uninstall()}}var N=new WeakMap;function P(e){let t=e;if(t.memoryMap instanceof Map||N.has(t))return()=>{};let n=new Map;N.set(t,n);let r=t.createTexture.bind(t),i=t.destroyTexture.bind(t);return t.createTexture=e=>{r(e),n.set(e,t.memoryMap.get(e))},t.destroyTexture=e=>{i(e),n.delete(e)},()=>{delete t.createTexture,delete t.destroyTexture,N.delete(t)}}function F(e){let t=e;return t.memoryMap instanceof Map?t.memoryMap:N.get(t)??new Map}function I({deep:e=!1}){let n=t(e=>e.renderer);return(0,o.useEffect)(()=>{let t=n,r=t.backend,i=new y;t.inspector=i;let o=P(t.info),s=!1;t.init().then(()=>{s||(r.trackTimestamp=!0)}).catch(e=>{console.warn(`Failed to enable GPU timestamp queries`,e)});let c=new h(t,()=>i.currentRender);i.deep=c,window.__deepDraws=c;let l=M(c,e);document.body.appendChild(l.root);let u=document.createElement(`style`);u.textContent=b,document.head.appendChild(u);let d=window.setInterval(()=>{l.update(i,t)},250);return()=>{s=!0,o(),l.dispose(),window.clearInterval(d),l.root.remove(),u.remove(),r.trackTimestamp=!1,t.inspector=new a}},[n,e]),null}export{I as ThreeInspector};
//# sourceMappingURL=ThreeInspector-CU0vkAlk.js.map