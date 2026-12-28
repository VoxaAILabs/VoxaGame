import {Race,colors,pos,length,gate} from './race'
import type {CircuitCopy} from './locale'
const ink='#182952'
function emblem(el:HTMLCanvasElement,copy:CircuitCopy){
 const g=el.getContext('2d')!;el.width=1500;el.height=1160
 g.scale(2,2);g.lineJoin='round';g.lineCap='round'
 function shape(fill:string,stroke:string,w:number,points:number[]){
   g.beginPath();for(let j=0;j<points.length;j+=2)g.lineTo(points[j],points[j+1]);g.closePath();g.lineWidth=w;g.strokeStyle=stroke;g.stroke();g.fillStyle=fill;g.fill()
 }
 function shine(x:number,y:number,r:number){
   shape('#fff276','#fff',4,[x-r,y,x-r*.21,y-r*.2,x,y-r*1.33,x+r*.22,y-r*.25,x+r,y,x+r*.2,y+r*.2,x,y+r*1.33,x-r*.21,y+r*.23])
 }
 function oval(x:number,y:number,r:number,h:number,a:number,c:string,s:string,w:number){
   g.beginPath();g.ellipse(x,y,r,h,a,0,Math.PI*2);g.fillStyle=c;g.fill();g.strokeStyle=s;g.lineWidth=w;g.stroke()
 }
 g.translate(371,291);g.rotate(-.108);g.transform(1,0,-.164,1,0,0);g.translate(-371,-291)
 for(let j=0;j<3;j++){
   const x=30+j*22,y=322+j*57
   shape(j===1?'#ff8418':'#ffdc26',ink,15,[x,y,292,y-24,310,y+23,x+73,y+24])
 }
 g.save();g.translate(503,118);g.rotate(.37)
 function flag(x:number,y:number){return [x*34,y*34+13*Math.sin(x*1.03)]}
 for(let k=-1;k<2;k++){
   if(k<1){
     let pts=[];for(let j=0;j<=5;j++)pts.push(...flag(j,0))
     for(let j=5;j>=0;j--)pts.push(...flag(j,4))
     shape(ink,k===-1?ink:'#fff',k===-1?28:13,pts)
   }else for(let x=0;x<5;x++)for(let y=0;y<4;y++){
     let fill=(x+y)%2?'#fffbe7':ink
     shape(fill,fill,1,[...flag(x,y),...flag(x+1,y),...flag(x+1,y+1),...flag(x,y+1)])
   }
 }
 g.restore()
 oval(178,139,94,94,0,'#ff8610',ink,16);oval(178,139,78,78,0,'#ffbd18','#fff8c1',9)
 for(let j=0;j<8;j++){
  g.beginPath();g.moveTo(178,139);g.lineTo(178+Math.cos(j*Math.PI/4)*78,139+Math.sin(j*Math.PI/4)*78)
  g.strokeStyle='#fff5ac';g.lineWidth=7;g.stroke()
 }
 oval(257,54,56,24,-.35,'#75cf26',ink,11);oval(254,47,35,7,-.35,'#ccff56','#ccff56',1)
 oval(185,48,38,19,.6,'#42bb4e',ink,11)
 const english=document.documentElement.lang==='en'
 g.font=english?'1000 188px "Arial Black",sans-serif':'1000 204px "PingFang SC","Microsoft YaHei",sans-serif'
 g.textAlign='center';g.textBaseline='middle'
 for(let j=0;j<2;j++){
   const word=copy.logo[j],x=j?409:348,y=j?383:195
   const grad=g.createLinearGradient(0,-90,0,94)
   const stops=j?['#ffff99','#ffdf22','#ffb000','#ff7812']:['#ffffff','#ffffef','#fff4c9','#ffdb8d']
   stops.forEach((v,k)=>grad.addColorStop([0,.48,.51,1][k],v))
   g.save();g.translate(x,y);g.scale(english?526/g.measureText(word).width:1.045,1)
   for(let [dy,w,c] of [[26,51,ink],[0,49,ink],[7,28,j?'#c43f10':'#da5221'],[0,25,'#fffbe5'],[0,14,ink],[0,7,grad]] as const){
     g.lineWidth=w;g.strokeStyle=c;g.strokeText(word,0,dy)
   }
   g.fillStyle=grad;g.fillText(word,0,0);g.restore()
 }
 shine(97,239,19);shine(563,63,24);shine(635,467,27);shine(682,416,9)
}
const icon=(p:string)=>'<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">'+p+'</svg>'
const speaker=icon('<path d="M2 9h4l6-5v16l-6-5H2Z"/><path d="M15 8q4 4 0 8m3-11q7 7 0 14" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>')
const mute=icon('<path d="M2 9h4l6-5v16l-6-5H2Z"/><path d="m15 9 6 6m0-6-6 6" fill="none" stroke="currentColor" stroke-width="2.4"/>')
const restart=icon('<path d="M5 4v6h6M6 9a7.7 7.7 0 1 1-.2 6" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>')
const arrow=icon('<path d="m15 4-8 8 8 8" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>')
const playIcon=icon('<path d="M4 4Q4 1 7 2L21 10Q23 12 21 14L7 22Q4 23 4 20Z"/>')
const fireIcon=icon('<path d="M11 1c1 7-7 9-7 14a8 8 0 0 0 16 0c0-2-1-6-4-8 0 2-1 4-2 4 1-5-1-8-3-10Z"/>')
const turnIcon=icon('<path d="M3 21v-5a10 10 0 0 1 10-10h1V2l9 7-9 7v-4h-1a4 4 0 0 0-4 4v5Z"/>')
const markers=[colors[0],'#1463ef','#d31c49','#9557ee']
export function timeCode(t:number){return String(Math.floor(t/60)).padStart(2,'0')+':'+(t%60).toFixed(2).padStart(5,'0')}
export function hud(root:HTMLElement,r:Race,copy:CircuitCopy){
 const ui=document.createElement('div')
 ui.id='ui'
 ui.innerHTML=`
 <div id="intro"><canvas id="emblem"></canvas><div id="guide"></div>
 <div id="touchGuide"></div></div>
 <div id="run">
  <div id="score"><div id="rank"><strong>4</strong><small> / 4</small></div>
   <div id="lap"><i></i> <span></span></div>
   <div id="clock"></div>
  </div>
  <canvas id="map" width="400" height="340"></canvas>
  <div id="cue" hidden><i>${turnIcon}${fireIcon}</i><b></b><span></span><div></div></div>
  <div id="speed"><strong></strong> km/h</div>
  <div id="meter"><span></span><div id="track"><div></div></div></div>
  <div id="call"></div>
  <div id="steer"><button id="left">${arrow}</button><button id="right">${arrow}</button></div>
  <button id="drift">${fireIcon}<span></span></button>
 </div>
 <div id="result"><div id="panel"><h1></h1><p></p><div id="rows"></div><button id="again"></button></div></div>
 `
 root.parentElement!.appendChild(ui)
 const get=(q:string)=>ui.querySelector<HTMLElement>(q)!
 const m=get('#map') as HTMLCanvasElement,g=m.getContext('2d')!
 const route=new Path2D()
 function dot(s:number){const a=pos(s);return [22+(a.x+1)*2,22+(a.z+73)*2] as const}
 for(let s=0;s<=length;s+=2)route.lineTo(...dot(s))
 route.closePath()
 let playerColor=markers[0]
 function color(i:number){return i?colors[i]:playerColor}
 function drawMap(){
   g.clearRect(0,0,400,340);g.strokeStyle='#192440ad';g.lineWidth=24;g.stroke(route)
   g.strokeStyle='#ffffffeb';g.lineWidth=12;g.stroke(route)
   for(let j=3;j>=0;j--){
     g.beginPath();g.arc(...dot(r.cars[j].s),j?10:16,0,Math.PI*2)
     g.fillStyle=color(j);g.fill();g.strokeStyle=j?ink:'white';g.lineWidth=5;g.stroke()
   }
   g.fillStyle=ink;g.fillRect(...dot(gate),9,13)
 }
 function bind(next:CircuitCopy){
   copy=next
   was=''
   emblem(get('#emblem') as HTMLCanvasElement,copy)
   get('#emblem').setAttribute('aria-label',copy.docTitle)
   get('#guide').innerHTML=copy.keyboard
   get('#touchGuide').textContent=copy.touch
   get('#left').setAttribute('aria-label',copy.steerLeft)
   get('#right').setAttribute('aria-label',copy.steerRight)
   get('#drift').setAttribute('aria-label',copy.slide)
   get('#again').innerHTML=restart+copy.again
   let start=document.querySelector<HTMLElement>('#btn-start')!
   if(start){
     let parent=start.parentElement!
     parent.classList.add('startbox')
     start.innerHTML=playIcon+copy.start
   }
   for(let [id,html,label] of [['btn-mute',lastMute?mute:speaker,copy.mute],['btn-hud-restart',restart,copy.restart]]){
     let b=document.getElementById(id)
     if(b){b.innerHTML=html;b.setAttribute('aria-label',label)}
   }
 }
 let was='',lastMute:boolean|undefined
 const rank=get('#rank strong'),lap=get('#lap span'),time=get('#clock'),call=get('#call'),speed=get('#speed strong'),meter=get('#meter span'),bar=get('#track div')
 const cue=get('#cue'),turnName=get('#cue b'),action=get('#cue span'),approach=get('#cue div')
 const left=get('#left'),right=get('#right'),driftLabel=get('#drift span')
 const touch=matchMedia('(pointer:coarse),(max-aspect-ratio:1)')
 function showTurn(){
   const turn=r.corner,ready=r.exitReady
   const side=turn?.side||0
   const dir=side===1?copy.right:copy.left,button=side===1?'→':'←'
   const held=r.drifting&&r.steer===side
   const correct=r.wide&&!ready
   const hint=correct&&Math.abs(r.player.x)>4.4?-Math.sign(r.player.x):side
   left.classList.toggle('hint',hint===-1&&!ready)
   right.classList.toggle('hint',hint===1&&!ready)
   ui.classList.toggle('ready',ready)
   driftLabel.textContent=ready?copy.release:copy.drift
   cue.hidden=!turn&&!correct
   if(cue.hidden)return
   cue.className=ready?'release':(hint<0?'left ':'')+(correct?'warning':'')
   turnName.textContent=ready?copy.boost:correct?copy.wide:dir
   action.textContent=ready?(touch.matches?copy.now:copy.space):
     correct?(hint===1?copy.recoverRight:copy.recoverLeft):
     held?(r.full?copy.holdExit:copy.holdCharge):
     touch.matches?(r.steer===side?copy.holdDrift:side===1?copy.slideRight:copy.slideLeft):
       copy.hold+' '+button+' + '+copy.spaceKey
   const s=r.player.s%length
   const part=turn?(ready?(turn.end-s)/(turn.end-turn.apex):(s-turn.entry)/(turn.apex-turn.entry)):0
   approach.style.transform='scaleX('+Math.min(1,Math.max(0,part))+')'
 }
 function draw(phase:string,silent:boolean,paint=0){
   let state=r.final?'result':phase==='menu'?'intro':'run'
   playerColor=markers[paint]
   if(state!==was){
     was=state
     for(let name of ['intro','run','result'])get('#'+name).hidden=name!==state
     if(state==='result'){
       get('h1').textContent=copy.placings[r.place]
       get('p').textContent=copy.time+'　'+timeCode(r.player.time)
       get('#rows').innerHTML=r.order.map((c,j)=>'<div class="'+(!c.i?'you':'')+'"><b>'+(j+1)+'</b><em style="background:'+color(c.i)+'"></em>'+copy.drivers[c.i]+(!c.i?copy.you:'')+'<small>'+(c.time?timeCode(c.time):copy.unfinished)+'</small></div>').join('')
     }
   }
   if(lastMute!==silent){
     let b=document.querySelector('#btn-mute')
     if(b){b.innerHTML=silent?mute:speaker;lastMute=silent}
   }
   if(state==='result')get('.you em').style.background=playerColor
   if(state!=='run')return
   if(rank.textContent!==String(r.place)){
     rank.textContent=String(r.place)
     if(!ui.classList.contains('calm'))rank.animate([{transform:'scale(1.52)',color:'#fff'},{transform:'scale(1)'}],{duration:351,easing:'ease-out'})
   }
   lap.textContent=copy.lap(r.lap);time.textContent=timeCode(r.clock)
   speed.textContent=String(Math.round(r.player.v*3.6))
   showTurn()
   call.textContent=r.hit?copy.hit:r.lapTime&&r.clock-r.lapTime<1.2?copy.finalLap:r.clock<.45?copy.go:''
   meter.textContent=r.wide?copy.slowing:r.boost?(r.strong?copy.turbo:copy.mini):
     r.exitReady?copy.now:r.full?copy.charged:r.drifting?(r.steer?copy.charging:copy.assisted):copy.meter
   bar.style.transform='scaleX('+(r.boost?r.boost/r.boostMax:r.charge)+')'
   ui.classList.toggle('lit',r.full||!!r.boost)
   drawMap()
 }
 return {ui,draw,get,bind}
}
