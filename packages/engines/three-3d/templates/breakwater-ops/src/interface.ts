import * as T from 'three'
import {names} from './skirmish'
import {teamDisplay} from './teamhud'
import {sat} from './carbine'
import {getStrings,type BreakwaterStrings,type Locale,type RetryKind} from './locale'
import {V,pi} from './visual'
const white='#f2fbff',pale='#b4ccd7',amber='#ffc263',mint='#83ffe2'
export const task=['肃清集装箱区','突入 07 号泵房','切断干扰器','抵御反击','赶到海堤撤离']
export const way=[[0,18],[0,28],[2.15,35.42],[0,48],[0,65]]

function resolveToastText(s:any,copy:BreakwaterStrings):string{
 switch(s.toastKey){
  case 'jammer':return copy.toastJammerDisabled
  case 'resupply':return copy.toastAmmoResupplied
  case 'empty':return copy.hintResupply
  case 'mag-full':return copy.toastMagFull
  case 'stage-1':return copy.toastYardClear
  case 'stage-2':return copy.toastPumpClear
  case 'stage-4':return copy.toastCounterRepelled
  case 'headshot':return copy.toastHeadshot
  case 'kill':return copy.toastKill
  default:return s.toast||''
 }
}

export function hud(initialLocale:Locale='en'){
 let locale:Locale=initialLocale
 let copy=getStrings(locale)
 let lastState:any=null
 const layer=document.createElement('div')
 layer.id='operation'
 layer.dataset.locale=locale
 const canvas=document.createElement('canvas')
 layer.appendChild(canvas)
 const c=canvas.getContext('2d')!
 const pad=document.createElement('div')
 pad.innerHTML='<div id="stick" data-voxa-action="stick"><i></i></div><div id="ads" class="btn"><i></i></div><div id="shoot" data-voxa-action="shoot" class="btn">◎</div><div id="reload" class="btn"></div><div id="use" class="btn"></div><div id="pause" class="btn">Ⅱ</div>'
 const result=document.createElement('div')
 result.id='result';result.hidden=true
 result.innerHTML='<section><small></small><h1></h1><p></p><div id="scores"></div><button id="retry"></button><button id="new"></button><button id="mode"></button></section>'
 const menu=document.createElement('button');menu.id='quick'
 const cover=document.getElementById('bay-cover')!
 layer.append(pad,result,menu);document.getElementById('game-shell')!.append(layer)
 let touch=matchMedia('(pointer: coarse)').matches||navigator.maxTouchPoints>0
 const node=(id:string)=>pad.querySelector('#'+id) as HTMLElement
 pad.hidden=true
 const stick=node('stick').firstChild as HTMLElement
 function syncStaticLabels(){
  layer.dataset.locale=locale
  node('reload').textContent=copy.touchReload
  node('use').textContent=copy.touchUse
  const newBtn=result.querySelector('#new') as HTMLElement|null
  if(newBtn)newBtn.textContent=copy.newMissionBtn
 }
 syncStaticLabels()
 function line(x:number,y:number,a:any,b:any,col:any,w=1){
  c.strokeStyle=col;c.lineWidth=w;c.beginPath();c.moveTo(x,y);c.lineTo(a,b);c.stroke()
 }
 function rect(x:number,y:number,w:number,h:number,col:any){c.fillStyle=col;c.fillRect(x,y,w,h)}
 function txt(str:any,x:number,y:number,size:number,col=white,align='left',weight=600,font='Arial'){
  c.textAlign=align as any;c.textBaseline='middle';c.font=weight+' '+size+'px '+font+',sans-serif';c.fillStyle=col;c.fillText(str,x,y)
 }
 function diamond(x:number,y:number,r:number,col:any,inside=true){
   c.save();c.translate(x,y);c.rotate(.785);c.strokeStyle=col;c.lineWidth=1.7;c.strokeRect(-r,-r,r*2,r*2)
   if(inside)rect(-2,-2,4,4,col)
   c.restore()
 }
 function draw(s:any,camera:T.PerspectiveCamera,enemies:any){
  lastState=s
  const modalOpen=Boolean(s.end||s.paused)
  const english=locale==='en'
  if(menu.hidden!==modalOpen)menu.hidden=modalOpen
  const menuLabel=s.playing?'Ⅱ':s.team?'CAMPAIGN':(english?'3V3':'团队竞技')
  const menuLanguage=s.showCover?'en':locale
  if(menu.textContent!==menuLabel||menu.lang!==menuLanguage){
    menu.lang=menuLanguage;menu.className=s.playing?'settings':'alternate';menu.textContent=menuLabel
    menu.title=s.playing?(english?'Pause / Mode':'暂停 / 切换模式'):menuLabel
  }
  if(cover.hidden===s.showCover)cover.hidden=!s.showCover
  // The cover menu only needs the two live buttons, not the combat HUD.
  if(s.showCover){
    if(!pad.hidden)pad.hidden=true
    return
  }
  const W=layer.clientWidth,H=layer.clientHeight,l=W/2,h=H/2,n=W<620,short=H<501,p=n||short?17:32
  const scale=Math.min(3,Math.max(window.devicePixelRatio||1,touch?2:1),Math.sqrt(2600000/(W*H)))
  if(canvas.width!==Math.round(W*scale)||canvas.height!==Math.round(H*scale)){canvas.width=Math.round(W*scale);canvas.height=Math.round(H*scale)}
  c.setTransform(scale,0,0,scale,0,0)
  // Label shadows belong only to the HUD. Never blur a screen-sized overlay.
  c.shadowColor='transparent';c.shadowBlur=0;c.shadowOffsetY=0
  c.globalAlpha=1
  c.clearRect(0,0,W,H)
  const grad=c.createRadialGradient(l,h,h*.31,l,h,Math.hypot(l,h))
  grad.addColorStop(0,'#00000000');grad.addColorStop(.77,'#020a1525');grad.addColorStop(1,'#020a1564')
  rect(0,0,W,H,grad)
  if(!modalOpen&&(s.hurt>0||s.hp<35)){
   const alpha=sat((s.reduce?.19:.49)*s.hurt+(s.hp<35?.22:0))
   c.save();c.translate(l,h);c.scale(l,h)
   const d=c.createRadialGradient(0,0,.63,0,0,1.18)
   d.addColorStop(0,'#ff331100');d.addColorStop(1,'rgba(161,12,4,'+alpha+')')
   rect(-1,-1,2,2,d);c.restore()
   if(s.hurt>0){
    c.save();c.translate(l,h);c.rotate(s.damageAngle-s.yaw)
    c.strokeStyle='#ff593b';c.lineWidth=5;c.beginPath();c.arc(0,0,Math.min(h*.34,121),-1.89,-1.25);c.stroke();c.restore()
   }
  }
  c.shadowBlur=4;c.shadowColor='#010911';c.shadowOffsetY=1
  const x=p,y=short?20:p+4,stage=s.stage,num=String(stage+1).padStart(2,'0'),en=enemies.filter((e:any)=>e.active&&e.hp>0).length
  if(s.team)teamDisplay(c,s,enemies,camera,W,H,english,touch)
  else{
  // Mission leader and progress
  const titleText=n?copy.hudTitleCompact:copy.hudTitle
  rect(x,y-6,3,14,amber);txt(titleText,x+12,y+1,13,amber)
  const titleW=c.measureText(titleText).width
  txt(' /  '+num+' — 05',x+12+titleW+8,y+1,11,pale,'left',500,'monospace')
  txt(copy.tasks[stage]??copy.tasks[0],x,y+28,n||short?17:20)
  const sub=stage===1&&s.d<26?copy.subAdvancePump:stage===2?copy.subApproachConsole:stage===4?copy.subReachFlare:copy.hostilesRemaining(en)
  txt(sub,x,y+52,13,pale)
  const az=s.yaw*180/pi
  if(!n){
   for(let i=Math.round(az/5)-8;i<=Math.round(az/5)+8;i++){
    let dx=(i*5-az)*(short?3:4.54),b=((i*5)%360+360)%360
    c.globalAlpha=sat(1.42-Math.abs(dx)/(short?116:176))
    line(l+dx,y-7,l+dx,y-(b%15?3:-1),pale)
    if(b%15===0)txt(b%90?b:['N','E','S','W'][b/90],l+dx,y+14,b%90?11:14,b%90?pale:white,'center')
   }c.globalAlpha=1
   c.fillStyle=amber;c.beginPath();c.moveTo(l-4,y-13);c.lineTo(l+4,y-13);c.lineTo(l,y-6);c.fill()
   if(!touch){txt(copy.sectors[stage]??copy.sectors[0],W-p-112,y,14,white,'right')
    txt('02  :  '+String(14+Math.floor(s.time/60)%46).padStart(2,'0')+'  /  LT',W-p-112,y+22,11,pale,'right',500,'monospace')}
  }
  const active=enemies.filter((e:any)=>e.active&&e.hp>0)
  let target=way[stage],markColor=stage===4?mint:amber,Y=3.29,display=(stage===1&&s.d<27||stage===2||stage===4)
  if(stage===0){target=[0,28];Y=6.97;display=s.d<19}
  if((active.length&&s.time-s.lastKill>6&&s.d>4||stage===3&&s.time-s.lastKill>4||stage===1&&s.d>=26)&&active.length&&stage!==2){
    const e=active.sort((a:any,b:any)=>a.dist-b.dist)[0];target=[e.x,e.d];Y=2.31;display=true;markColor='#ff9364'
  }
  if(stage===2||stage===4)Y=2.5
  if(display&&!s.useable&&!modalOpen){
   const dx=target[0]-s.x,dz=target[1]-s.d,D=Math.hypot(dx,dz)
   const dir=Math.atan2(dx,dz)-s.yaw
   const point=V(target[0],Y,-target[1]).project(camera)
   let X=l*(1+point.x),Yp=h*(1-point.y)
   if(Math.cos(dir)<0||X<32||X>W-32){
    const side=Math.sin(dir)>0?1:-1
    X=side<0?33:W-33;Yp=h-43;txt(side<0?'‹':'›',X+side*17,Yp,26,markColor,'center')
   }
   Yp=Math.max(short?68:93,Math.min(h*1.32,Yp))
   if(Math.abs(X-l)<44&&Math.abs(Yp-h)<51)Yp=h-64
   c.globalAlpha=s.ads>.5?.57:.94
   diamond(X,Yp,7,markColor);txt(Math.ceil(D)+' m',X,Yp-23,13,white,'center')
   c.globalAlpha=1
  }
  }
  if(s.ads<.88&&!s.respawn&&!modalOpen&&s.playing){
   const gap=5+s.kick*8+s.speed*3
   c.globalAlpha=1-s.ads
   for(let i=0;i<4;i++){
    const a=i*pi/2
    line(l+Math.cos(a)*gap,h+Math.sin(a)*gap,l+Math.cos(a)*(gap+6),h+Math.sin(a)*(gap+6),white,1.5)
   }
   rect(l-1,h-1,2,2,white);c.globalAlpha=1
  }
  if(s.hit>0&&!modalOpen&&!s.respawn){
    for(let i=0;i<4;i++){
     let a=i*pi/2+pi/4
     line(l+Math.cos(a)*10,h+Math.sin(a)*10,l+Math.cos(a)*20,h+Math.sin(a)*20,s.fatal?'#ff623e':white,2.5)
    }
  }
  if(s.toastTime>0&&!modalOpen&&!s.respawn&&!(s.team&&['kill','headshot'].includes(s.toastKey))){
    const toastText=resolveToastText(s,copy)
    if(toastText)txt(toastText,l,h+(short?54:77),14,amber,'center')
  }
  const hint=s.reserve===0&&s.ammo===0?copy.hintResupply:s.useable?(touch?copy.hintCutJammerTouch:copy.hintCutJammerDesktop):s.reload>0?copy.hintReloading:s.ammo<=6?(touch?copy.hintLowAmmoTouch:copy.hintLowAmmoDesktop):''
  if(hint&&!modalOpen&&!s.respawn){
    txt(hint,l,h+34,14,white,'center')
    if(s.reload>0){rect(l-46,h+49,92,2,'#000000aa');rect(l-46,h+49,s.reload*92,2,amber)}
  }
  if(!s.team){
  const b=H-(short?18:p+6),w=n?105:short?110:161
  const hp=s.hp<35?'#ff7656':mint
  rect(p,b-23,16,5,hp);rect(p+5.5,b-28.5,5,16,hp)
  txt(Math.ceil(s.hp),p+26,b-19,25,white);if(s.crouch>.64)txt(copy.crouchTag,p+78,b-16,13,mint)
  for(let i=0;i<10;i++){
    rect(p+i*w/10,b,w/10-2,5,'#a7b9bd44');rect(p+i*w/10,b,(w/10-2)*sat(s.hp/10-i),5,hp)
  }
  const right=W-p
  if(!n&&!short){
    c.save();c.translate(right-199,b-26);c.scale(.78,.78);c.fillStyle=white
    c.beginPath()
    const a=[0,0,26,0,26,-3,61,-3,62,-8,73,-8,74,-4,80,-4,80,-2,91,-2,91,0,113,0,113,12,108,12,95,6,80,6,81,15,76,15,71,6,64,6,62,18,55,17,56,5,26,5,26,3,0,3]
    for(let i=0;i<a.length;i+=2)c.lineTo(a[i],a[i+1])
    c.fill();c.restore()
    txt(copy.weaponModeTag,right-115,b+1,11,pale,'right')
  }
  txt(String(s.ammo).padStart(2,'0'),right-54,b-15,short?28:39,s.ammo<7?amber:white,'right',700)
  txt('/  '+s.reserve,right,b-11,16,pale,'right')
  for(let i=0;i<30;i++)rect(right-98+i*3.29,b,2.07,5,i<s.ammo?amber:'#8997a488')
  }
  if(!touch&&!short&&W>1120&&(!s.active||s.time<9)&&s.playing&&!modalOpen&&!s.respawn){
   c.save()
   c.font='500 13px Arial,sans-serif'
   const hintWidth=c.measureText(copy.controlsHintDesktop).width+28
   c.shadowBlur=0
   rect(l-hintWidth*.5,H-46,hintWidth,27,'#041124bc')
   rect(l-hintWidth*.5,H-46,3,27,s.team?'#28dffe':amber)
   txt(copy.controlsHintDesktop,l,H-32,13,'#f4fbff','center',500)
   c.restore()
  }
  stick.style.transform='translate('+s.jx*35+'px,'+s.jy*35+'px)'
  node('use').hidden=!s.useable
  node('ads').classList.toggle('on',s.aim)
  pad.hidden=!touch||modalOpen||!s.playing
 }
 function dialog(s:any){
  lastState=s
  result.hidden=!s.end&&!s.paused
  if(result.hidden)return
  const win=s.end==='cleared'
  const retryKind:RetryKind=s.paused?'paused':win?'cleared':s.checkpoint?'checkpoint':'failed'
  const statusText=win?copy.clearedLead:(copy.tasks[s.stage]??copy.tasks[0])
  const acc=s.shots?Math.round(s.hits/s.shots*100):0
  result.querySelector('small')!.textContent=copy.dialogStageTag(s.stage)
  result.querySelector('h1')!.textContent=s.paused?copy.dialogTitlePaused:win?copy.dialogTitleCleared:copy.dialogTitleFailed
  result.querySelector('p')!.textContent=copy.dialogStats(statusText,s.kills,acc)
  result.querySelector('#retry')!.textContent=copy.retryBtn(retryKind)
  result.querySelector('#new')!.textContent=copy.newMissionBtn
  const en=locale==='en'
  result.querySelector('#mode')!.textContent=s.team?(en?'Switch to campaign':'切换至雨夜战役'):(en?'Switch to 3V3':'切换至 3V3 团队竞技')
  const scores=result.querySelector('#scores') as HTMLElement
  scores.hidden=!s.team
  if(s.team){
   scores.replaceChildren()
   const standings=[[s,...s.roster.slice(3)],s.roster.slice(0,3)]
   for(const [i,group] of standings.entries()){
    const side=document.createElement('div')
    const top=document.createElement('strong')
    top.innerHTML='<b>'+(i===0?(en?'BLUE':'蓝队'):(en?'RED':'红队'))+' '+s.score[i]+'</b><i>'+(en?'K':'击杀')+'</i><i>'+(en?'D':'阵亡')+'</i>'
    side.append(top)
    for(const actor of group.sort((a:any,b:any)=>b.kills-a.kills)){
     const row=document.createElement('div')
     if(actor===s)row.className='mine'
     row.innerHTML='<b>'+names[actor.id]+(actor===s?(en?' • YOU':' · 你'):'')+'</b><i>'+actor.kills+'</i><i>'+actor.deaths+'</i>'
     side.append(row)
    }
    scores.append(side)
   }
   result.querySelector('small')!.textContent=en?'TIDAL BAY   /   TEAM DEATHMATCH':'潮汐湾    /    3V3 团队竞技'
   result.querySelector('h1')!.textContent=s.paused?(en?'PAUSED':'对战暂停'):win?(en?'VICTORY':'团队胜利'):(en?'DEFEAT':'团队落败')
   result.querySelector('p')!.textContent=s.score.join('  –  ')+(en?'     •     Kills  ':'　｜　击杀 ')+s.kills+(en?'    Deaths  ':'　阵亡 ')+s.deaths+(en?'    Accuracy  ':'　命中 ')+acc+'%'
   result.querySelector('#retry')!.textContent=s.paused?(en?'Resume   ↵':'返回对战    ↵'):(en?'Play again   ↵':'再来一局    ↵')
   result.querySelector('#new')!.textContent=en?'Restart   N':'重新开局    N'
  }
  ;(result.querySelector('#new') as HTMLElement).hidden=win||s.team&&!s.paused
 }
 function setLocale(next:Locale){
  if(next===locale)return
  locale=next
  copy=getStrings(locale)
  syncStaticLabels()
  if(lastState&&!result.hidden)dialog(lastState)
 }
 return {layer,result,menu,dialog,draw,setLocale,enable(){touch=true}}
}
